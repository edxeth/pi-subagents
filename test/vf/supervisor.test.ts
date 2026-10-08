import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { afterEach, describe, it } from "node:test";
import { assert, createTestDir } from "../support/index.ts";
import {
	isProcessAlive,
	ownedBodyMarkerPath,
	ownedBodyRequest,
	ownedBodyToken,
	registerOwnedRun,
	startOwnedSupervisedRun,
	teardownOwnedSupervisors,
} from "../support/supervisor-teardown.ts";
import {
	isJsonObject,
	parseJson,
	readJsonString,
	readPositiveJsonNumber,
	type JsonObject,
} from "../../src/session/session-json.ts";
import {
	atomicWriteFileSync,
	claimDelivery,
	isLeaseStale,
	isPidAlive,
	isTerminalState,
	readManifest,
	runFilePaths,
	updateManifest,
	writeManifest,
	type SupervisorManifest,
	type SupervisorRequest,
} from "../../src/vf/supervisor/manifest.ts";
import { attachRun, cancelRun, claimRunResult, waitForRunResult } from "../../src/vf/supervisor/run-client.ts";
import { getSupervisorMainPath } from "../../src/vf/supervisor/spawn.ts";

const NODE = process.execPath;

const MAIN = getSupervisorMainPath();

function processRequest(script: string, extra: Partial<SupervisorRequest> = {}): SupervisorRequest {
	return {
		kind: "process",
		command: NODE,
		args: ["-e", script],
		...extra,
	};
}

interface SupervisorProcessResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

function spawnSupervisor(args: string[]): SupervisorProcessResult {
	const result = spawnSync(NODE, args, { encoding: "utf8", timeout: 60_000 });

	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

void describe("supervisor manifest primitives", () => {
	void it("writes and reads a manifest atomically", () => {
		const runDir = createTestDir();

		const manifest: SupervisorManifest = {
			version: 1,
			runId: "vf-test",
			createdAt: new Date().toISOString(),
			state: "running",
			leaseId: "lease1",
			lease: null,
			body: null,
			request: processRequest("process.exit(0)"),
			result: null,
		};

		writeManifest(runDir, manifest);
		const read = readManifest(runDir);
		assert.equal(read.runId, "vf-test");
		assert.deepEqual(read.request.args, ["-e", "process.exit(0)"]);
		assert.ok(existsSync(runFilePaths(runDir).manifest));
		assert.equal(isTerminalState(read.state), false);
	});

	void it("rejects manifests with the wrong version and reports a missing one", () => {
		const runDir = createTestDir();
		mkdirSync(runDir, { recursive: true });
		writeFileSync(runFilePaths(runDir).manifest, '{"version": 99}');
		assert.throws(() => readManifest(runDir), /version 99/);
		rmSync(runFilePaths(runDir).manifest);
		assert.throws(() => readManifest(runDir), /No supervised-run manifest/);
	});

	void it("tells corrupt, mis-shaped, and unidentified manifests apart", () => {
		const runDir = createTestDir();
		mkdirSync(runDir, { recursive: true });
		const manifestPath = runFilePaths(runDir).manifest;

		const valid = {
			version: 1,
			runId: "vf-shape",
			createdAt: "2026-01-01T00:00:00.000Z",
			state: "running",
			leaseId: "l1",
			lease: null,
			body: null,
			request: { kind: "process", command: "node", args: [] },
			result: null,
		};

		writeFileSync(manifestPath, '{"version": 1, "runId"');
		assert.throws(() => readManifest(runDir), /is not valid JSON/);

		for (const garbage of ["null", "[]", '"text"', "5"]) {
			writeFileSync(manifestPath, garbage);
			assert.throws(
				() => readManifest(runDir),
				/has version undefined/,
				`JSON ${garbage} is a version fault, not a crash`,
			);
		}

		writeFileSync(manifestPath, JSON.stringify({ ...valid, runId: "" }));
		assert.throws(() => readManifest(runDir), /missing runId, leaseId, or request/);
		writeFileSync(manifestPath, JSON.stringify({ ...valid, request: {} }));
		assert.throws(() => readManifest(runDir), /missing runId, leaseId, or request/);

		for (const broken of [
			{ ...valid, state: "paused" },
			{ ...valid, lease: { pid: "1" } },
			{ ...valid, body: { pid: 1 } },
			{ ...valid, request: { kind: "other", command: "node", args: [] } },
			{ ...valid, request: { kind: "process", command: "node", args: [1] } },
			{ ...valid, request: { kind: "process", command: "node", args: [], env: { A: 1 } } },
			{ ...valid, request: { kind: "process", command: "node", args: [], timeoutMs: "5000" } },
			{ ...valid, result: { ok: true } },
		]) {
			writeFileSync(manifestPath, JSON.stringify(broken));
			assert.throws(() => readManifest(runDir), /does not have the supervised-run manifest shape/);
		}

		// Optional request fields are accepted whole: a string-record env, a string cwd, a numeric timeout.
		writeFileSync(
			manifestPath,
			JSON.stringify({
				...valid,
				request: { kind: "process", command: "node", args: [], cwd: "/work", env: { A: "x" }, timeoutMs: 5_000 },
			}),
		);
		assert.equal(readManifest(runDir).request.kind, "process");
	});

	void it("reads a manifest an earlier writer left without lease, body, or result, and keeps extra fields on update", () => {
		const runDir = createTestDir();
		mkdirSync(runDir, { recursive: true });

		writeFileSync(
			runFilePaths(runDir).manifest,
			JSON.stringify({
				version: 1,
				runId: "vf-legacy",
				createdAt: "2026-01-01T00:00:00.000Z",
				state: "running",
				leaseId: "l1",
				request: { kind: "process", command: "node", args: [], futureRequestField: 1 },
				futureField: { nested: true },
			}),
		);

		const read = readManifest(runDir);
		assert.equal(read.lease, null);
		assert.equal(read.body, null);
		assert.equal(read.result, null);

		updateManifest(runDir, (current) => {
			current.state = "cancelled";
		});

		const stored = JSON.parse(readFileSync(runFilePaths(runDir).manifest, "utf8"));
		assert.equal(stored.state, "cancelled");
		assert.deepEqual(stored.futureField, { nested: true });
		assert.equal(stored.request.futureRequestField, 1);
	});

	void it("fails loudly on a corrupt delivery claim instead of reporting it as someone else's", () => {
		const runDir = createTestDir();
		mkdirSync(runDir, { recursive: true });
		const claimPath = runFilePaths(runDir).deliveryClaim;

		writeFileSync(claimPath, "");
		assert.throws(() => claimDelivery(runDir, null), SyntaxError);
		writeFileSync(claimPath, '{"claimedAt": "now"}');
		assert.throws(() => claimDelivery(runDir, null), /Delivery claim at .* is malformed/);
	});

	void it("keeps the generic supervisor entrypoint free of non-builtin imports", () => {
		// The detached process resolves modules outside the host (no Typebox, no SDK).
		const seen = new Set<string>();
		const external: string[] = [];

		const visit = (file: string): void => {
			if (seen.has(file)) return;
			seen.add(file);
			const source = readFileSync(file, "utf8");

			// Type-only imports are erased before the process loads the module.
			for (const match of source.matchAll(/^(?:import|export)\s+(?!type\s)[^;]*?from\s+"([^"]+)"/gms)) {
				const specifier = match[1];

				if (specifier.startsWith(".")) visit(resolvePath(dirname(file), specifier));
				else if (!specifier.startsWith("node:")) external.push(`${specifier} (from ${file})`);
			}
		};

		visit(MAIN);
		assert.deepEqual(external, []);
	});

	void it("atomic writes leave no temp files behind", () => {
		const dir = createTestDir();
		const path = join(dir, "f.json");
		atomicWriteFileSync(path, '{"a":1}');
		atomicWriteFileSync(path, '{"a":2}');
		assert.equal(readFileSync(path, "utf8"), '{"a":2}');
		assert.deepEqual(readdirSync(dir), ["f.json"]);
	});

	void it("reports a rename failure and cleans its temp file when the target cannot be replaced", () => {
		const dir = createTestDir();
		const blocked = join(dir, "blocked.json");
		mkdirSync(blocked);
		writeFileSync(join(blocked, "occupant"), "a directory cannot be renamed over");

		assert.throws(() => atomicWriteFileSync(blocked, "{}"), /rename|is a directory|EISDIR|ENOTEMPTY|EPERM/i);
		assert.deepEqual(readdirSync(dir), ["blocked.json"], "no temp file may survive the failure");
	});

	void it("treats an unfyncable directory as best-effort instead of failing the write", () => {
		const dir = createTestDir();

		// Write+execute without read: the post-rename directory fsync cannot open the
		// directory for reading, which only platforms/filesystems without directory
		// fsync normally hit.
		chmodSync(dir, 0o300);

		try {
			writeManifest(dir, {
				version: 1,
				runId: "vf-fsync",
				createdAt: new Date().toISOString(),
				state: "running",
				leaseId: "l",
				lease: null,
				body: null,
				request: processRequest("1"),
				result: null,
			});
			assert.equal(readManifest(dir).runId, "vf-fsync", "the write must still land");
		} finally {
			chmodSync(dir, 0o700);
		}
	});

	void it("claims delivery exactly once; later claimants see the first claim", () => {
		const runDir = createTestDir();
		const result = { ok: true, stdoutBytes: 0, stderrBytes: 0, finishedAt: new Date().toISOString() };
		const first = claimDelivery(runDir, result);
		const second = claimDelivery(runDir, result);
		const third = claimDelivery(runDir, result);
		assert.equal(first.claimed, true);
		assert.equal(second.claimed, false);
		assert.equal(third.claimed, false);
		assert.equal(second.claim.claimedAt, first.claim.claimedAt);
		assert.equal(second.claim.pid, first.claim.pid);
	});

	void it("never claims when the O_EXCL create loses, even though existsSync saw no claim", () => {
		const runDir = createTestDir();

		// A dangling claim symlink reads as absent to existsSync but still makes the
		// exclusive create fail with EEXIST — the deterministic stand-in for losing
		// the create race against another claimer. The loser must fall back to
		// reading the existing claim, not report its own claim.
		symlinkSync(join(runDir, "absent-claim.json"), runFilePaths(runDir).deliveryClaim);

		assert.throws(() => claimDelivery(runDir, null), /ENOENT|no such file/);
		assert.ok(
			lstatSync(runFilePaths(runDir).deliveryClaim).isSymbolicLink(),
			"the existing claim link stays untouched",
		);
	});

	void it("treats a lease as stale only when the supervisor is dead AND the heartbeat is old", () => {
		const base: SupervisorManifest = {
			version: 1,
			runId: "vf-x",
			createdAt: new Date().toISOString(),
			state: "running",
			leaseId: "l",
			lease: null,
			body: null,
			request: processRequest("1"),
			result: null,
		};

		assert.equal(isLeaseStale(base), true, "no lease at all is stale");

		const live: SupervisorManifest = {
			...base,
			lease: {
				pid: process.pid,
				leaseId: "l",
				runtime: "node",
				startedAt: new Date().toISOString(),
				heartbeatAt: new Date().toISOString(),
			},
		};

		assert.equal(isLeaseStale(live), false, "this test process is alive");
		const liveLease = live.lease;
		assert.ok(liveLease, "live lease recorded");
		const deadPid = 3_999_999;

		const dead: SupervisorManifest = {
			...base,
			lease: { ...liveLease, pid: deadPid },
		};

		assert.equal(isLeaseStale(dead, Date.now() + 120_000), true, "dead pid + old heartbeat");
		assert.equal(isLeaseStale(dead, Date.now()), false, "dead pid but fresh heartbeat");
		assert.equal(isPidAlive(deadPid), false);

		// A heartbeat that cannot be parsed is never fresh, and a lease without a usable pid is unowned.
		const unparsable: SupervisorManifest = {
			...base,
			lease: { ...liveLease, pid: deadPid, heartbeatAt: "not-a-timestamp" },
		};

		assert.equal(isLeaseStale(unparsable, Date.now()), true, "unparsable heartbeat is stale immediately");
		assert.equal(isPidAlive(0), false, "pid 0 owns nothing");
		assert.equal(isPidAlive(-3), false, "a negative pid owns nothing");
		assert.equal(isPidAlive(undefined), false, "a missing pid owns nothing");
	});
});

// These edge cases pin guards whose mutants survived the original suite
// (mutation census in reports/supervisor-mutation-campaign.md, tests T1-T14);
// each test corrupts exactly one guarded field or probes one boundary so a
// red suite names the broken guard.

function manifestFixture(): JsonObject {
	return {
		version: 1,
		runId: "vf-edge",
		createdAt: "2026-01-01T00:00:00.000Z",
		state: "running",
		leaseId: "l1",
		lease: null,
		body: null,
		request: { kind: "process", command: "node", args: [] },
		result: null,
	};
}

// Overridden fields with an undefined value are dropped by JSON.stringify,
// which is how the fixtures below express "field absent".
function leaseFixture(fields: JsonObject): JsonObject {
	return {
		pid: 123,
		leaseId: "l1",
		runtime: "node",
		startedAt: "2026-01-01T00:00:00.000Z",
		heartbeatAt: "2026-01-01T00:00:00.000Z",
		...fields,
	};
}

function resultFixture(fields: JsonObject): JsonObject {
	return {
		ok: true,
		stdoutBytes: 0,
		stderrBytes: 0,
		finishedAt: "2026-01-01T00:00:00.000Z",
		...fields,
	};
}

function assertManifestRejected(corrupted: JsonObject, note: string): void {
	const runDir = createTestDir();
	writeFileSync(runFilePaths(runDir).manifest, JSON.stringify(corrupted));
	assert.throws(() => readManifest(runDir), /does not have the supervised-run manifest shape/, note);
}

void describe("supervisor guard edge cases", () => {
	void it("rejects a result block without ok", () => {
		assertManifestRejected({ ...manifestFixture(), result: resultFixture({ ok: undefined }) }, "result without ok");
	});

	void it("rejects a lease without leaseId", () => {
		assertManifestRejected(
			{ ...manifestFixture(), lease: leaseFixture({ leaseId: undefined }) },
			"lease without leaseId",
		);
	});

	void it("rejects a lease with a non-number pid", () => {
		assertManifestRejected({ ...manifestFixture(), lease: leaseFixture({ pid: "123" }) }, "lease with string pid");
	});

	void it("rejects a lease without runtime", () => {
		assertManifestRejected(
			{ ...manifestFixture(), lease: leaseFixture({ runtime: undefined }) },
			"lease without runtime",
		);
	});

	void it("rejects a lease without startedAt", () => {
		assertManifestRejected(
			{ ...manifestFixture(), lease: leaseFixture({ startedAt: undefined }) },
			"lease without startedAt",
		);
	});

	void it("rejects a lease without heartbeatAt", () => {
		assertManifestRejected(
			{ ...manifestFixture(), lease: leaseFixture({ heartbeatAt: undefined }) },
			"lease without heartbeatAt",
		);
	});

	void it("rejects a body without startedAt", () => {
		assertManifestRejected({ ...manifestFixture(), body: { pid: 1, pgid: 1 } }, "body without startedAt");
	});

	void it("rejects a result without stderrBytes", () => {
		assertManifestRejected(
			{ ...manifestFixture(), result: resultFixture({ stderrBytes: undefined }) },
			"result without stderrBytes",
		);
	});

	void it("rejects a result without finishedAt", () => {
		assertManifestRejected(
			{ ...manifestFixture(), result: resultFixture({ finishedAt: undefined }) },
			"result without finishedAt",
		);
	});

	void it("fails loudly on a delivery claim without a digest", () => {
		const runDir = createTestDir();
		writeFileSync(
			runFilePaths(runDir).deliveryClaim,
			JSON.stringify({ claimedAt: "2026-01-01T00:00:00.000Z", pid: process.pid }),
		);
		assert.throws(() => claimDelivery(runDir, null), /Delivery claim at .* is malformed/);
	});

	void it("fails loudly on a null request instead of crashing on it", () => {
		const runDir = createTestDir();
		writeFileSync(runFilePaths(runDir).manifest, JSON.stringify({ ...manifestFixture(), request: null }));
		assert.throws(() => readManifest(runDir), /missing runId, leaseId, or request/);
	});

	void it("rejects an async updateManifest mutator", () => {
		const runDir = createTestDir();
		writeManifest(runDir, {
			version: 1,
			runId: "vf-sync-guard",
			createdAt: new Date().toISOString(),
			state: "running",
			leaseId: "l1",
			lease: null,
			body: null,
			request: processRequest("1"),
			result: null,
		});
		assert.throws(() => updateManifest(runDir, async () => {}), /updateManifest mutator must be synchronous/);
	});

	void it("propagates a non-EEXIST delivery-claim write error", () => {
		const runDir = createTestDir();

		// Read-only run dir: the O_EXCL claim create fails with EACCES — a
		// coded error that is not EEXIST and must surface as-is instead of
		// being misread as "someone else claimed" (which would report ENOENT
		// from the fallback read of a claim that was never written).
		chmodSync(runDir, 0o555);

		try {
			assert.throws(() => claimDelivery(runDir, null), /EACCES/);
		} finally {
			chmodSync(runDir, 0o700);
		}
	});

	void it("reports pid -1 as dead even though the kill(-1, 0) probe succeeds", () => {
		// kill(-1, 0) probes permission across the caller's processes and
		// typically succeeds; only the non-positive guard keeps -1 dead.
		assert.equal(isPidAlive(-1), false);
	});

	void it("reports pid 1 as alive (EPERM means the process exists)", () => {
		assert.equal(isPidAlive(1), true);
	});
});

void describe("detached supervisor process (live)", () => {
	// Every launch below is registered: the teardown after each test reaps
	// any supervisor or owned body the test left behind, including when an
	// assertion fails mid-test.
	afterEach(() => teardownOwnedSupervisors());

	void it("runs a body process to completion and records the result", async () => {
		const baseDir = createTestDir();

		const started = startOwnedSupervisedRun({
			baseDir,
			request: processRequest("console.log('hello from body'); process.exit(0)"),
		});

		const manifest = await waitForRunResult(started.runDir, { timeoutMs: 30_000 });
		assert.equal(manifest.state, "completed");
		assert.equal(manifest.result?.ok, true);
		assert.equal(manifest.result?.exitCode, 0);
		assert.equal(manifest.result?.error, undefined);
		assert.match(readFileSync(join(started.runDir, "stdout.log"), "utf8"), /hello from body/);
		assert.ok(existsSync(started.supervisorLogPath));
	});

	void it("records a failing body as failed with its exit code", async () => {
		const baseDir = createTestDir();

		const started = startOwnedSupervisedRun({
			baseDir,
			request: processRequest("process.stderr.write('boom\\n'); process.exit(3)"),
		});

		const manifest = await waitForRunResult(started.runDir, { timeoutMs: 30_000 });
		assert.equal(manifest.state, "failed");
		assert.equal(manifest.result?.ok, false);
		assert.equal(manifest.result?.exitCode, 3);
		assert.match(manifest.result?.error ?? "", /exited with code 3/);
		assert.ok((manifest.result?.stderrBytes ?? 0) > 0);
	});

	void it("keeps supervisor logs separate from body output", async () => {
		const baseDir = createTestDir();

		const started = startOwnedSupervisedRun({
			baseDir,
			request: processRequest("console.log('BODY-STDOUT'); process.exit(0)"),
		});

		await waitForRunResult(started.runDir, { timeoutMs: 30_000 });
		const supervisorLog = readFileSync(started.supervisorLogPath, "utf8");
		const bodyStdout = readFileSync(join(started.runDir, "stdout.log"), "utf8");
		assert.match(supervisorLog, /claimed run/);
		assert.match(supervisorLog, /finished: outcome=exit/);

		// Every supervisor log line is a supervisor line; body output is not
		// interleaved (the spawn echo quoting the command is still a
		// supervisor line).
		for (const line of supervisorLog.split("\n")) {
			if (line.trim()) assert.match(line, /^\[vf-supervisor /);
		}

		assert.match(bodyStdout, /BODY-STDOUT/);
	});

	void it("delivers the result exactly once across claims and re-attach", async () => {
		const baseDir = createTestDir();
		const started = startOwnedSupervisedRun({ baseDir, request: processRequest("process.exit(0)") });
		await waitForRunResult(started.runDir, { timeoutMs: 30_000 });
		const first = claimRunResult(started.runDir);
		const second = claimRunResult(started.runDir);
		assert.equal(first.claimed, true);
		assert.ok(first.result?.ok);
		assert.equal(second.claimed, false);
		assert.equal(second.alreadyDeliveredBy?.pid, first.claim?.pid);
		assert.equal(second.result?.ok, true, "result stays readable for audit");
		const snapshot = attachRun(started.runDir);
		assert.equal(snapshot.delivered, true);
		assert.equal(snapshot.claim?.pid, first.claim?.pid);

		// The supervisor is one-shot: it must exit shortly after the
		// terminal write (the write can land a tick before process exit).
		for (let i = 0; i < 100 && attachRun(started.runDir).supervisorAlive; i++) {
			// oxlint-disable-next-line no-await-in-loop -- poll: each liveness probe must follow the previous delay.
			await new Promise((resolve) => setTimeout(resolve, 100));
		}

		assert.equal(attachRun(started.runDir).supervisorAlive, false, "supervisor exits after one run");
	});

	void it("cancels via sentinel + SIGTERM and marks the run cancelled", async () => {
		const baseDir = createTestDir();

		const started = startOwnedSupervisedRun({
			baseDir,
			request: processRequest("console.log('long body starting'); setInterval(()=>{},1000)"),
		});

		let sawBody = false;

		for (let i = 0; i < 150; i++) {
			if (readManifest(started.runDir).body?.pid) {
				sawBody = true;
				break;
			}

			// oxlint-disable-next-line no-await-in-loop -- poll: each manifest read must follow the previous delay.
			await new Promise((resolve) => setTimeout(resolve, 100));
		}

		assert.ok(sawBody, "body should spawn");
		const { outcome } = await cancelRun(started.runDir, { timeoutMs: 30_000 });
		assert.equal(outcome, "cancelled");
		const manifest = readManifest(started.runDir);
		assert.equal(manifest.state, "cancelled");
		assert.equal(manifest.result?.ok, false);
		assert.equal(manifest.result?.error, "cancelled");
		assert.ok(existsSync(runFilePaths(started.runDir).cancelSentinel));
		const again = await cancelRun(started.runDir);
		assert.equal(again.outcome, "already-terminal");
	});

	void it("enforces the body timeout by killing the process group", async () => {
		const baseDir = createTestDir();

		// The indefinite body is owned-wrapped: it writes its own {pid, token}
		// marker so teardown can reap it even when a mutation makes this
		// supervisor exit right after spawning the body. The timeout stays at
		// 1500ms: this fixture is about the timeout group kill.
		const started = startOwnedSupervisedRun({
			baseDir,
			request: ownedBodyRequest(
				{
					kind: "process",
					command: NODE,
					args: ["-e", "console.log('loop'); setInterval(()=>{},1000)"],
					timeoutMs: 1500,
				},
				{ markerPath: ownedBodyMarkerPath(baseDir), token: ownedBodyToken() },
			),
		});

		const manifest = await waitForRunResult(started.runDir, { timeoutMs: 30_000 });
		assert.equal(manifest.state, "failed");
		assert.match(manifest.result?.error ?? "", /timed out after 1500ms/);
	});

	void it("rejects a wrong lease id and refuses to steal a live lease", async () => {
		const baseDir = createTestDir();

		const started = startOwnedSupervisedRun({
			baseDir,
			request: processRequest("setInterval(()=>{},1000)"), // long body keeps the real supervisor alive
		});

		const wrong = spawnSupervisor([MAIN, started.runDir, "wrong-lease"]);
		assert.equal(wrong.status, 5);
		assert.match(wrong.stderr, /lease mismatch/);

		// Wait for the real supervisor to claim, then try to steal its lease.
		let claimedPid = 0;

		for (let i = 0; i < 150; i++) {
			const lease = readManifest(started.runDir).lease;

			if (lease?.pid) {
				claimedPid = lease.pid;
				break;
			}

			// oxlint-disable-next-line no-await-in-loop -- poll: each manifest read must follow the previous delay.
			await new Promise((resolve) => setTimeout(resolve, 100));
		}

		assert.ok(claimedPid > 0, "real supervisor should claim the lease");
		const refuse = spawnSupervisor([MAIN, started.runDir, started.leaseId]);
		assert.equal(refuse.status, 5);
		assert.match(refuse.stderr, /still owns this run/);
		// The real supervisor still owns the run: cancel through it.
		const { outcome } = await cancelRun(started.runDir, { timeoutMs: 30_000 });
		assert.equal(outcome, "cancelled");
		assert.equal(isPidAlive(claimedPid), false);
	});

	void it("is a no-op when the run is already terminal", async () => {
		const baseDir = createTestDir();
		const started = startOwnedSupervisedRun({ baseDir, request: processRequest("process.exit(0)") });
		await waitForRunResult(started.runDir, { timeoutMs: 30_000 });
		const replay = spawnSupervisor([MAIN, started.runDir, started.leaseId]);
		assert.equal(replay.status, 0);
		assert.equal(readManifest(started.runDir).state, "completed");
	});
});

void describe("supervisor survives parent exit and takeover", () => {
	afterEach(() => teardownOwnedSupervisors());

	void it("completes the run after the spawning parent process is gone", async () => {
		const baseDir = createTestDir();
		// A short-lived parent: starts the run, hands off the run dir, exits.
		const runClientUrl = new URL("../../src/vf/supervisor/run-client.ts", import.meta.url).href;

		const parentScript = `
const { startSupervisedRun } = await import(${JSON.stringify(runClientUrl)});
const { writeFileSync } = await import("node:fs");
const started = startSupervisedRun({
  baseDir: ${JSON.stringify(baseDir)},
  request: { kind: "process", command: process.execPath, args: ["-e", "setTimeout(()=>{console.log('late finish');process.exit(0)},1500)"] },
});
writeFileSync(${JSON.stringify(join(baseDir, "parent-handoff.json"))}, JSON.stringify({ runDir: started.runDir, supervisorPid: started.supervisorPid }));
`;

		const parent = spawn(NODE, ["--input-type=module", "-e", parentScript], { stdio: "inherit" });
		const parentExit = new Promise<number>((resolve) => parent.on("exit", (code) => resolve(code ?? -1)));
		assert.equal(await parentExit, 0, "short-lived parent must exit cleanly");

		const handoffValue = parseJson(readFileSync(join(baseDir, "parent-handoff.json"), "utf8"));
		assert.ok(isJsonObject(handoffValue), "parent handoff is a JSON object");
		const handoffRunDir = readJsonString(handoffValue.runDir);
		assert.ok(handoffRunDir, "parent handoff records the run dir");
		const handoffPid = readPositiveJsonNumber(handoffValue.supervisorPid);
		assert.ok(handoffPid, "parent handoff records the captured supervisor pid");

		// The run outlives the short-lived parent; register the captured
		// identity so the describe-level teardown owns it even when the wait
		// below fails.
		registerOwnedRun({
			runDir: handoffRunDir,
			supervisorPid: handoffPid,
			leaseId: readManifest(handoffRunDir).leaseId,
			bodyMarkerPath: null,
		});

		// Parent gone; the detached supervisor must still finish the body.
		const manifest = await waitForRunResult(handoffRunDir, { timeoutMs: 30_000 });
		assert.equal(manifest.state, "completed");
		assert.equal(manifest.result?.ok, true);
		assert.match(readFileSync(join(handoffRunDir, "stdout.log"), "utf8"), /late finish/);
		// The replacement parent delivers exactly once.
		const claim = claimRunResult(handoffRunDir);
		assert.equal(claim.claimed, true);
	});

	void it("kills an orphaned body left by a crashed supervisor on takeover", async () => {
		const baseDir = createTestDir();
		const runId = "vf-takeover-test";
		const runDir = join(baseDir, runId);
		mkdirSync(runDir, { recursive: true });

		// Simulate a crashed supervisor: stale dead lease + still-running orphan body.
		const orphan = spawn(NODE, ["-e", "console.log('orphan body'); setInterval(()=>{},1000)"], {
			stdio: "ignore",
			detached: true,
		});

		const orphanPid = orphan.pid ?? 0;
		// Keep the exit listener attached so this test process reaps the
		// orphan; an unreaped zombie would keep `kill(pid, 0)` succeeding.
		orphan.on("exit", () => {});

		try {
			writeManifest(runDir, {
				version: 1,
				runId,
				createdAt: new Date(Date.now() - 60_000).toISOString(),
				state: "running",
				leaseId: "lease-takeover",
				lease: {
					pid: 3_999_999,
					leaseId: "lease-takeover",
					runtime: "node",
					startedAt: new Date(Date.now() - 60_000).toISOString(),
					heartbeatAt: new Date(Date.now() - 60_000).toISOString(),
				},
				body: { pid: orphanPid, pgid: orphanPid, startedAt: new Date(Date.now() - 60_000).toISOString() },
				request: processRequest("console.log('fresh body'); process.exit(0)"),
				result: null,
			});
			const takeover = spawnSupervisor([MAIN, runDir, "lease-takeover"]);
			assert.equal(takeover.status, 0);
			assert.match(takeover.stdout, /killing stale body/);

			for (let i = 0; i < 150 && isPidAlive(orphanPid); i++) {
				// oxlint-disable-next-line no-await-in-loop -- poll: each liveness probe must follow the previous delay.
				await new Promise((resolve) => setTimeout(resolve, 100));
			}

			assert.equal(isPidAlive(orphanPid), false, "orphaned body must be killed on takeover");
			const final = readManifest(runDir);
			assert.equal(final.state, "completed");
			assert.match(readFileSync(join(runDir, "stdout.log"), "utf8"), /fresh body/);
		} finally {
			// Cleanup must not depend on the manifest module's liveness probe:
			// a liveness mutation could otherwise skip this kill. The behavior
			// assertions above keep isPidAlive; only this cleanup goes through
			// the fixture's built-in probe.
			if (orphanPid > 0 && isProcessAlive(orphanPid)) {
				process.kill(orphanPid, "SIGKILL");
			}
		}
	});
});
