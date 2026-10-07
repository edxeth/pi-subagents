import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import {
	cancelVerifiedRun,
	isVerifiedRunOrphaned,
	listVerifiedRuns,
	respawnVerifiedSupervisor,
	waitForVerifiedRunResult,
} from "../../src/vf/run/client.ts";
import { writeVerifiedRunManifest, type VerifiedRunManifest } from "../../src/vf/run/types.ts";
import { assert, createTestDir } from "../support/index.ts";

/**
 * Manifest-only guards for the parent-side verified-run client API
 * (src/vf/run/client.ts). No live supervisors: every case drives the public
 * functions against hand-written run manifests, so guard throws, wait
 * rejection paths, cancel semantics, and run discovery are pinned at the
 * cheapest boundary that can catch a regression.
 */

function makeRunDir(name: string): string {
	const runDir = join(createTestDir(), name);
	mkdirSync(runDir, { recursive: true });

	return runDir;
}

function baseManifest(runDir: string, overrides: Partial<VerifiedRunManifest> = {}): VerifiedRunManifest {
	const manifest: VerifiedRunManifest = {
		version: 3,
		runId: basename(runDir),
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		state: "running",
		leaseId: "lease-test",
		lease: null,
		request: {
			kind: "verified-fanout",
			name: "vf-worker",
			title: "VF guard fixture",
			piCommand: process.execPath,
			piCommandArgs: [],
			taskArtifact: join(runDir, "task.md"),
			taskPrompt: "do the thing",
			sourceRepo: runDir,
			baseCommit: "0".repeat(40),
			agent: "vf-worker",
			candidateCount: 1,
			candidates: [
				{
					index: 1,
					sessionFile: join(runDir, "c1.session.jsonl"),
					worktree: join(runDir, "wt-c1"),
					internalBranch: "vf/internal-c1",
					args: [],
					env: {},
					launchEntryCount: 0,
				},
			],
			verifier: { model: "m", thinking: null, env: {}, criteriaPath: join(runDir, "criteria.md") },
			env: {},
			parentSessionId: null,
			createdAt: new Date().toISOString(),
		},
		candidates: [
			{
				index: 1,
				pid: null,
				pgid: 0,
				startedAt: new Date().toISOString(),
				exitCode: 0,
				exitSignal: null,
				settled: true,
			},
		],
		result: null,
		...overrides,
	};

	writeVerifiedRunManifest(runDir, manifest);

	return manifest;
}

void describe("verified-run client guards (manifest-only)", () => {
	void it("respawn refuses a terminal run instead of spawning over its result", () => {
		const runDir = makeRunDir("respawn-terminal");
		baseManifest(runDir, { state: "completed" });
		assert.throws(() => respawnVerifiedSupervisor(runDir), /already completed/);
	});

	void it("respawn refuses while the recorded lease pid is still alive", () => {
		const runDir = makeRunDir("respawn-live-lease");
		baseManifest(runDir, {
			state: "running",
			lease: {
				pid: process.pid,
				label: "test",
				startedAt: new Date().toISOString(),
				heartbeatAt: new Date().toISOString(),
			},
		});
		assert.throws(() => respawnVerifiedSupervisor(runDir), /is still alive/);
	});

	void it("wait rejects with the abort reason when the caller's signal is already aborted", async () => {
		const runDir = makeRunDir("wait-aborted");
		baseManifest(runDir);
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(waitForVerifiedRunResult(runDir, { signal: controller.signal, pollMs: 5 }), /wait aborted/);
	});

	void it("wait rejects with a timeout error after timeoutMs on a never-settling run", async () => {
		const runDir = makeRunDir("wait-timeout");
		baseManifest(runDir);
		const controller = new AbortController();
		const wait = waitForVerifiedRunResult(runDir, { timeoutMs: 15, pollMs: 2, signal: controller.signal });
		const guard = setTimeout(() => controller.abort("cleanup"), 2_000);
		await assert.rejects(wait, (error: Error) => /Timed out waiting for verified run/.test(error.message));
		clearTimeout(guard);
	});

	void it("wait resolves with the terminal manifest when the run settles before timeoutMs", async () => {
		const runDir = makeRunDir("wait-settles");

		baseManifest(runDir);
		const wait = waitForVerifiedRunResult(runDir, { timeoutMs: 5_000, pollMs: 5 });
		// Settle only after the first poll has seen the running state, so a broken
		// deadline (negative or absent) is observable as a timeout.
		const settle = setTimeout(() => baseManifest(runDir, { state: "completed" }), 20);

		try {
			assert.equal((await wait).state, "completed");
		} finally {
			clearTimeout(settle);
		}
	});

	void it("cancel of a terminal run reports already-terminal and never writes the cancel sentinel", async () => {
		const runDir = makeRunDir("cancel-terminal");
		baseManifest(runDir, { state: "failed" });
		const outcome = await cancelVerifiedRun(runDir);
		assert.equal(outcome.outcome, "already-terminal");
		assert.equal(existsSync(join(runDir, "cancel")), false, "terminal runs must not be asked to cancel");
	});

	void it("cancel of a running run asks the supervisor to cancel instead of lying about terminality", async () => {
		const runDir = makeRunDir("cancel-running");
		baseManifest(runDir);
		// No supervisor: the wait times out, but the sentinel must already exist.
		await assert.rejects(cancelVerifiedRun(runDir, { timeoutMs: 30, pollMs: 5 }), /Timed out waiting/);
		assert.equal(existsSync(join(runDir, "cancel")), true, "the cancel sentinel is written before waiting");
	});

	void it("orphan detection: terminal runs are never orphaned; a running run without a live lease is", () => {
		const runDir = makeRunDir("orphan-detection");

		const terminal = baseManifest(runDir, { state: "failed" });
		assert.equal(isVerifiedRunOrphaned({ manifest: terminal, supervisorAlive: false, delivered: false }), false);

		const leased = baseManifest(runDir, {
			state: "running",
			lease: {
				pid: process.pid,
				label: "test",
				startedAt: new Date().toISOString(),
				heartbeatAt: new Date().toISOString(),
			},
		});

		assert.equal(isVerifiedRunOrphaned({ manifest: leased, supervisorAlive: true, delivered: false }), false);

		const leaseless = baseManifest(runDir, { state: "running", lease: null });
		assert.equal(isVerifiedRunOrphaned({ manifest: leaseless, supervisorAlive: false, delivered: false }), true);
	});

	void it("listVerifiedRuns yields [] for a missing runs root and only directories otherwise", () => {
		const baseDir = createTestDir();
		assert.deepEqual(listVerifiedRuns(baseDir), []);

		const root = join(baseDir, "vf-runs");
		mkdirSync(join(root, "run-a"), { recursive: true });
		writeFileSync(join(root, "loose-file"), "not a run\n");
		assert.deepEqual(listVerifiedRuns(baseDir), [join(root, "run-a")]);
	});
});
