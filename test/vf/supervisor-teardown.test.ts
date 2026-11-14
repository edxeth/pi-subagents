import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { assert, createTestDir } from "../support/index.ts";
import {
	isProcessAlive,
	isProcessGroupAlive,
	isZombieProcess,
	ownedBodyMarkerPath,
	ownedBodyRequest,
	ownedBodyToken,
	decideOwnedBodyIdentity,
	pollForFirst,
	readOwnedBodyMarker,
	registerOwnedRun,
	startOwnedSupervisedRun,
	teardownOwnedSupervisors,
	waitForOwnedBodyMarker,
	waitForProcessExit,
	waitForProcessGroupExit,
	OWNED_BODY_MARKER_ENV,
	type OwnedBodyIdentity,
	type OwnedTeardownResult,
	type ProcStat,
} from "../support/supervisor-teardown.ts";
import { readManifest, type SupervisorRequest } from "../../src/vf/supervisor/manifest.ts";
import { isJsonObject, parseJson, readJsonNumber } from "../../src/session/session-json.ts";

const NODE = process.execPath;

function processRequest(script: string, extra: Partial<SupervisorRequest> = {}): SupervisorRequest {
	return {
		kind: "process",
		command: NODE,
		args: ["-e", script],
		...extra,
	};
}

const INDEFINITE_BODY = "setInterval(()=>{},1000)";

void describe("owned supervisor teardown", () => {
	afterEach(() => teardownOwnedSupervisors());

	void it("reaps the owned supervisor and body even when the test body failed an assertion", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);
		const token = ownedBodyToken();

		const started = startOwnedSupervisedRun({
			baseDir,
			request: ownedBodyRequest(processRequest(`console.log('owned body'); ${INDEFINITE_BODY}`), { markerPath, token }),
		});

		assert.ok(started.supervisorPid > 0, "spawn captures the supervisor pid");
		const marker = await waitForOwnedBodyMarker(markerPath);

		// The describe-level afterEach runs the same teardown after any test
		// outcome. Throw a real assertion failure and catch it at the boundary
		// a test runner uses, then verify the failure path leaves nothing alive.
		assert.throws(
			() => assert.equal(started.supervisorPid, -1, "deliberately failing assertion"),
			/deliberately failing assertion/,
		);

		const result = await teardownOwnedSupervisors();
		assert.deepEqual(result.pending, [], "a captured body is never pending");
		assert.equal(result.records.length, 1);
		assert.equal(result.records[0]?.supervisorOutcome, "terminated");
		// The supervisor's graceful SIGTERM-cancel usually reaps the body before
		// the marker step runs; either settlement means nothing is left running.
		assert.ok(
			result.records[0]?.bodyOutcome === "terminated" || result.records[0]?.bodyOutcome === "already-dead",
			`body settled via teardown or the supervisor cancel, got ${result.records[0]?.bodyOutcome}`,
		);
		assert.equal(await waitForProcessExit(started.supervisorPid), true, "supervisor must be reaped");
		assert.equal(await waitForProcessExit(marker.pid), true, "owned body must be reaped after the failure path");
	});

	void it("reaps the owned body group after the supervisor died mid-run", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);
		const token = ownedBodyToken();

		const started = startOwnedSupervisedRun({
			baseDir,
			request: ownedBodyRequest(processRequest(INDEFINITE_BODY), { markerPath, token }),
		});

		const marker = await waitForOwnedBodyMarker(markerPath);

		// Arrange the broken state: the supervisor is killed outright while the
		// detached body group keeps running orphaned.
		process.kill(started.supervisorPid, "SIGKILL");
		assert.equal(await waitForProcessExit(started.supervisorPid), true, "supervisor arranged dead");
		assert.ok(isProcessAlive(marker.pid), "body outlives its supervisor");

		const result = await teardownOwnedSupervisors();
		assert.equal(result.records[0]?.supervisorOutcome, "already-dead");
		assert.equal(result.records[0]?.bodyOutcome, "terminated");
		assert.equal(await waitForProcessExit(marker.pid), true, "orphaned body must be reaped by teardown");
		assert.equal(await waitForProcessGroupExit(marker.pid), true, "the owned group must be empty");
	});

	void it("terminates a leaderless owned group left behind by an exited body leader", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);
		const token = ownedBodyToken();

		// The body leader spawns a same-group descendant and exits; the
		// descendant keeps the group alive with no leader to interrogate.
		const started = startOwnedSupervisedRun({
			baseDir,
			request: ownedBodyRequest(
				processRequest(
					`const { spawn } = require("node:child_process");
const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(INDEFINITE_BODY)}], { stdio: "ignore" });
descendant.unref();`,
				),
				{ markerPath, token },
			),
		});

		const marker = await waitForOwnedBodyMarker(markerPath);
		assert.equal(await waitForProcessExit(marker.pid), true, "leader arranged exited");
		assert.ok(isProcessGroupAlive(marker.pid), "the descendant keeps the leaderless group alive");

		const result = await teardownOwnedSupervisors();
		assert.equal(result.records[0]?.bodyOutcome, "leaderless-group-terminated");
		assert.ok(
			result.records[0]?.warnings.some((warning) => warning.includes("captured marker")),
			"the shared ownership gate must decide identity (and record the fallback) before the first signal",
		);
		assert.equal(
			await waitForProcessGroupExit(marker.pid),
			true,
			"teardown must empty the group without a live leader",
		);
		assert.equal(await waitForProcessExit(started.supervisorPid), true, "the supervisor settles once its body exits");
	});

	void it("does not signal a registry entry whose live argv only prefix-matches the run dir", async () => {
		const baseDir = createTestDir();
		const runDir = join(baseDir, "vf-prefix-decoy-run");
		const decoy = spawn(NODE, ["-e", INDEFINITE_BODY, `${runDir}/sibling`], { stdio: "ignore" });
		decoy.on("exit", () => {});
		const decoyPid = decoy.pid;
		assert.ok(decoyPid, "decoy spawned");
		registerOwnedRun({ runDir, supervisorPid: decoyPid, leaseId: "decoy-lease", bodyMarkerPath: null });

		try {
			const result = await teardownOwnedSupervisors();
			assert.equal(result.records[0]?.supervisorOutcome, "identity-mismatch");
			assert.ok(
				result.records[0]?.warnings.some((warning) => warning.includes("not signalled")),
				"the refusal must be recorded as a warning",
			);
			assert.ok(isProcessAlive(decoyPid), "a live prefix-matching process must not be signalled");
		} finally {
			decoy.kill("SIGKILL");
		}

		assert.equal(await waitForProcessExit(decoyPid), true, "the test owns its decoy cleanup");
	});

	void it("does not signal a live process forged into an owned-body marker", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);
		// Forge a marker that names this very test process with a token its
		// argv cannot carry: teardown must reject the live mismatching identity.
		writeFileSync(markerPath, JSON.stringify({ pid: process.pid, token: "forged-ownership-token" }));
		registerOwnedRun({ runDir: baseDir, supervisorPid: 0, leaseId: "forged-lease", bodyMarkerPath: markerPath });

		const result = await teardownOwnedSupervisors();
		assert.equal(result.records[0]?.supervisorOutcome, "not-captured");
		assert.equal(result.records[0]?.bodyOutcome, "argv-mismatch");
		assert.ok(
			result.records[0]?.warnings.some((warning) => warning.includes("ownership token")),
			"the forged identity must be refused with a recorded warning",
		);
		assert.ok(isProcessAlive(process.pid), "the test process must survive teardown of a forged marker");
	});

	void it("captures a late body marker after a broken supervisor died and still terminates the body", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);
		const token = ownedBodyToken();

		const started = startOwnedSupervisedRun({
			baseDir,
			request: ownedBodyRequest(processRequest(INDEFINITE_BODY), { markerPath, token, markerDelayMs: 1500 }),
		});

		// Arrange precisely: the supervisor has spawned the body (manifest body
		// recorded) but the delayed marker cannot exist yet; then the
		// supervisor dies outright.
		await pollForFirst(() => (readManifest(started.runDir).body?.pid ? true : undefined));
		process.kill(started.supervisorPid, "SIGKILL");
		assert.equal(await waitForProcessExit(started.supervisorPid), true, "supervisor arranged dead");

		const result = await teardownOwnedSupervisors();
		assert.deepEqual(result.pending, [], "a marker that arrives within the bounded wait is not pending");
		assert.equal(result.records[0]?.supervisorOutcome, "already-dead");
		assert.equal(result.records[0]?.bodyOutcome, "terminated");

		const marker = readOwnedBodyMarker(markerPath);
		assert.ok(marker, "the late marker must have arrived before teardown returned");
		assert.equal(
			await waitForProcessExit(marker.pid),
			true,
			"teardown must terminate the late-marker body; the poll must not time out",
		);
		assert.equal(await waitForProcessGroupExit(marker.pid), true, "the late body's group must be empty");
	});

	void it("retains a pending record and warns when the body marker never arrives", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);

		const started = startOwnedSupervisedRun({
			baseDir,
			// The env registers the marker contract, but this body never writes
			// it: cleanup must retain the run as pending instead of inventing
			// ownership from the mutable manifest.
			request: { ...processRequest(INDEFINITE_BODY), env: { [OWNED_BODY_MARKER_ENV]: markerPath } },
		});

		await pollForFirst(() => (readManifest(started.runDir).body?.pid ? true : undefined));
		// Read the body pid for the no-leak assertion before teardown runs: the
		// supervisor's terminal write clears manifest.body.
		const bodyPid = readManifest(started.runDir).body?.pid;
		assert.ok(bodyPid, "the supervisor recorded its body");

		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message: string) => {
			warnings.push(message);
		};

		let result: OwnedTeardownResult;

		try {
			result = await teardownOwnedSupervisors();
		} finally {
			console.warn = originalWarn;
		}

		assert.equal(result.pending.length, 1, "the unmarkable body must be retained");
		assert.equal(result.pending[0]?.runDir, started.runDir);
		assert.equal(result.pending[0]?.markerPath, markerPath);
		assert.equal(result.records[0]?.bodyOutcome, "no-marker");
		assert.ok(
			warnings.some((warning) => warning.includes("cleanup incomplete")),
			"incomplete capture must produce the explicit cleanup-incomplete warning",
		);

		// No leak: the supervisor's own cancel path terminates the body it
		// spawned; the manifest body pid was read above for this behavior
		// assertion only (cleanup never trusts it).
		assert.equal(await waitForProcessExit(bodyPid), true, "the unmarkable body must still be dead");
		assert.equal(result.records[0]?.supervisorOutcome, "terminated");
	});

	void it("kills a SIGTERM-resistant descendant after its verified leader exits during the grace wait", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);
		const token = ownedBodyToken();
		const descendantRecordPath = join(baseDir, "owned-descendant.json");

		// The leader stays alive long enough for teardown to take the live path,
		// spawns a same-group descendant that ignores SIGTERM, records the
		// descendant pid for the no-leak assertion, then exits on its own.
		const wrapped = ownedBodyRequest(
			processRequest(`const { spawn } = require("node:child_process");
const fs = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM',function(){});setInterval(function(){},1000);"], { stdio: "ignore" });
descendant.unref();
fs.writeFileSync(process.env.VF_OWNED_DESCENDANT_RECORD, JSON.stringify({ pid: descendant.pid }));
setTimeout(function(){}, 8000);`),
			{ markerPath, token },
		);

		const started = startOwnedSupervisedRun({
			baseDir,
			request: { ...wrapped, env: { ...wrapped.env, VF_OWNED_DESCENDANT_RECORD: descendantRecordPath } },
		});

		const marker = await waitForOwnedBodyMarker(markerPath);

		const record = await pollForFirst(() => {
			try {
				const value = parseJson(readFileSync(descendantRecordPath, "utf8"));

				if (isJsonObject(value)) return readJsonNumber(value.pid);

				return undefined;
			} catch {
				return undefined;
			}
		});

		assert.ok(record !== undefined, "the leader recorded its resistant descendant");
		const descendantPid = record;
		assert.ok(isProcessAlive(marker.pid), "leader must still be alive so teardown takes the live path");
		// The supervisor must not be able to save the group via its own cancel
		// path: with the supervisor dead, teardown's group identity decision is
		// the only cleanup left.
		process.kill(started.supervisorPid, "SIGKILL");
		assert.equal(await waitForProcessExit(started.supervisorPid), true, "supervisor arranged dead");

		try {
			const result = await teardownOwnedSupervisors();
			assert.equal(result.records[0]?.supervisorOutcome, "already-dead");
			// The leader dies on SIGTERM mid-grace; the descendant ignores it.
			// The recheck must allow the verified transition to an absent leader
			// and still escalate to SIGKILL for the surviving descendant.
			assert.equal(result.records[0]?.bodyOutcome, "terminated");
			assert.equal(
				await waitForProcessGroupExit(marker.pid),
				true,
				"the group must be emptied through SIGKILL after the leader exited; the poll must not time out",
			);
			assert.equal(await waitForProcessExit(descendantPid), true, "the resistant descendant must be reaped");
		} finally {
			if (isProcessAlive(descendantPid)) process.kill(descendantPid, "SIGKILL");
		}
	});

	void it("decides group ownership from current leader state at every gate", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);
		const token = ownedBodyToken();
		startOwnedSupervisedRun({
			baseDir,
			// A real owned run provides the first-party marker; the leader state
			// and argv inputs below are the controlled boundary (they stand in
			// for ps reads that cannot be produced natively, like missing
			// ps output or a reused leader pid mid-grace).
			request: ownedBodyRequest(processRequest(INDEFINITE_BODY), { markerPath, token }),
		});
		const marker = await waitForOwnedBodyMarker(markerPath);

		const identity = (leaderStat: ProcStat | null, leaderArgv: string[] | null): OwnedBodyIdentity => {
			return { marker, leaderStat, leaderArgv };
		};

		// Readable nonempty argv always outranks stat (stat and argv are
		// separate reads): a readable mismatching cmdline rejects whatever an
		// earlier stat read claimed about absence or zombie state.
		assert.equal(decideOwnedBodyIdentity(identity({ state: "S", pgrp: marker.pid }, [NODE, "unrelated"])).holds, false);
		assert.equal(decideOwnedBodyIdentity(identity(null, [NODE, "unrelated"])).holds, false);
		assert.equal(
			decideOwnedBodyIdentity(identity({ state: "Z", pgrp: marker.pid }, [NODE, "unrelated"])).holds,
			false,
			"a stale zombie stat read must not override readable mismatching argv",
		);
		// Token-carrying live leader owns, with readable evidence (no fallback).
		const tokened = decideOwnedBodyIdentity(identity({ state: "S", pgrp: marker.pid }, [NODE, marker.token]));
		assert.equal(tokened.holds, true);
		assert.equal(tokened.usedCapturedMarkerFallback, false);
		// Unavailable ps reads fall back to the captured first-party marker
		// instead of silently skipping cleanup; the decision flags the fallback
		// so every gate that relies on it records the captured-marker warning.
		const fallback = decideOwnedBodyIdentity(identity({ state: "S", pgrp: marker.pid }, null));
		assert.equal(fallback.holds, true);
		assert.equal(fallback.usedCapturedMarkerFallback, true);
		assert.equal(decideOwnedBodyIdentity(identity(null, null)).usedCapturedMarkerFallback, true);
		// An absent leader cannot mismatch: escalation may proceed.
		assert.equal(decideOwnedBodyIdentity(identity(null, null)).holds, true);
		// A zombie leader owns only while it still leads the captured group.
		assert.equal(decideOwnedBodyIdentity(identity({ state: "Z", pgrp: marker.pid }, [])).holds, true);
		assert.equal(decideOwnedBodyIdentity(identity({ state: "Z", pgrp: 12345 }, [])).holds, false);
	});

	void it("terminates a zombie leader's owned group and verifies it empties after the holder releases it", async () => {
		const baseDir = createTestDir();
		const markerPath = ownedBodyMarkerPath(baseDir);
		const token = ownedBodyToken();

		// A fork fixture whose direct parent never reaps: the leader exits
		// after spawning a same-group descendant, so the kernel holds it as a
		// zombie group leader while the descendant keeps the group alive.
		const leaderScript = `const fs = require("node:fs");
const { spawn } = require("node:child_process");
const token = process.argv[process.argv.length - 1];
const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(INDEFINITE_BODY)}], { stdio: "ignore" });
descendant.unref();
fs.writeFileSync(process.env.VF_OWNED_BODY_MARKER, JSON.stringify({ pid: process.pid, token }));`;

		// The holder starts the leader in its own session and then blocks its
		// event loop: Node reaps children only from the loop, so the exited
		// leader stays an unreaped zombie for as long as the holder lives.
		const holderScript = `const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", process.env.VF_OWNED_LEADER_SCRIPT, process.argv[process.argv.length - 1]], { detached: true, stdio: "ignore" });
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);`;

		const holder = spawn(NODE, ["-e", holderScript, token], {
			env: {
				...process.env,
				VF_OWNED_LEADER_SCRIPT: leaderScript,
				[OWNED_BODY_MARKER_ENV]: markerPath,
			},
			stdio: ["ignore", "ignore", "ignore"],
		});

		const holderPid = holder.pid;
		assert.ok(holderPid, "holder spawned");
		holder.on("exit", () => {});
		registerOwnedRun({ runDir: baseDir, supervisorPid: 0, leaseId: "zombie-fixture", bodyMarkerPath: markerPath });

		try {
			const marker = await waitForOwnedBodyMarker(markerPath);
			assert.ok(
				await pollForFirst(() => (isZombieProcess(marker.pid) ? true : undefined)),
				"the fixture must hold the leader as a zombie group leader",
			);
			assert.ok(isProcessGroupAlive(marker.pid), "the descendant keeps the held leader's group alive");

			const result = await teardownOwnedSupervisors();
			assert.equal(result.records[0]?.supervisorOutcome, "not-captured");
			assert.equal(result.records[0]?.bodyOutcome, "zombie-group-terminated");
			assert.ok(
				result.records[0]?.warnings.some((warning) => warning.includes("held zombie leader")),
				"a held zombie cannot be signalled away; the record must say so",
			);

			// The zombie leader is only reaped when its holder releases it:
			// release, then require the group to actually empty.
			process.kill(holderPid, "SIGKILL");
			assert.equal(
				await waitForProcessGroupExit(marker.pid),
				true,
				"teardown must terminate the zombie-led group so it empties once the holder releases it; the poll must not time out",
			);
			assert.ok(!isProcessAlive(marker.pid), "the released zombie leader must be fully gone");
		} finally {
			if (isProcessAlive(holderPid)) process.kill(holderPid, "SIGKILL");
		}
	});
});
