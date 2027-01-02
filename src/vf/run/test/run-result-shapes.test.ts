import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { JsonObject } from "../../../session/session-json.ts";
import { requestVerifiedRunCancel } from "../client.ts";
import { awaitLaunchedRun } from "../launched-run-watch.ts";
import { acquireVerifiedRunDeliveryLease } from "../run-leases.ts";
import { verifiedRunToSubagentResult } from "../run-report.ts";
import { verifiedRunFilePaths, writeVerifiedRunManifest, type VerifiedRunManifest } from "../types.ts";
import { assert, createTestDir } from "../../../../test/support/index.ts";

const MANIFEST_TIME = "2026-08-22T00:00:00.000Z";

function manifestRequest() {
	return {
		kind: "verified-fanout",
		name: "vf-test",
		title: "VF run",
		piCommand: "pi",
		piCommandArgs: [],
		taskArtifact: "task.md",
		taskPrompt: "candidate task prompt",
		sourceRepo: "/repo",
		baseCommit: "base",
		agent: "tester",
		candidateCount: 1,
		candidates: [
			{
				index: 1,
				sessionFile: "/s1.jsonl",
				worktree: "/w1",
				internalBranch: "vf-1",
				args: [],
				env: {},
				launchEntryCount: 0,
			},
		],
		verifier: { model: "deepseek-v4-flash", thinking: null, env: {}, criteriaPath: "/criteria.md" },
		env: {},
		parentSessionId: "session-origin",
		createdAt: MANIFEST_TIME,
	} satisfies VerifiedRunManifest["request"];
}

function minimalManifest(runId: string, overrides: Partial<JsonObject> = {}) {
	return {
		version: 3,
		runId,
		createdAt: MANIFEST_TIME,
		updatedAt: MANIFEST_TIME,
		state: "running",
		leaseId: "lease-1",
		lease: null,
		request: manifestRequest(),
		candidates: [],
		result: null,
		...overrides,
	} satisfies VerifiedRunManifest;
}

void describe("verifiedRunToSubagentResult shapes", () => {
	const runDir = "/verified-runs/vf-shape";

	void it("reports a terminal run without a recorded result as failed", () => {
		const manifest = minimalManifest("vf-noresult", { state: "cancelled" });
		const result = verifiedRunToSubagentResult(manifest, runDir, { name: "vf-run", task: "t" }, 1000);

		assert.equal(result.exitCode, 1);
		assert.match(result.summary, /llm-as-a-verifier run vf-noresult is cancelled with no recorded result\./);
		assert.equal(result.errorMessage, "run cancelled without a result");
		assert.equal(result.sessionFile, "/s1.jsonl");
	});

	void it("reports a selection-phase failure through the failure fields", () => {
		const manifest = minimalManifest("vf-failed", {
			state: "failed",
			result: { ok: false, failure: { code: "verification-failed", message: "backend rejected the request" } },
		});

		const result = verifiedRunToSubagentResult(manifest, runDir, { name: "vf-run", task: "t" }, 1000);

		assert.equal(result.exitCode, 1);
		assert.equal(result.summary, "backend rejected the request");
		assert.equal(result.errorMessage, "verification-failed: backend rejected the request");
	});

	void it("falls back to a generic message when a failed run recorded no failure detail", () => {
		const manifest = minimalManifest("vf-bare", { state: "failed", result: { ok: false } });

		const result = verifiedRunToSubagentResult(manifest, runDir, { name: "vf-run", task: "t" }, 1000);

		assert.equal(result.exitCode, 1);
		assert.match(result.summary, /run vf-bare failed\./);
		assert.equal(result.errorMessage, "run failed");
	});
});

void describe("launched run abort grace", () => {
	let root = "";
	let lastRunDir = "";

	afterEach(() => {
		if (root) {
			if (lastRunDir) chmodSync(lastRunDir, 0o755);
			rmSync(root, { recursive: true, force: true });
			root = "";
			lastRunDir = "";
		}
	});

	void it("surfaces the settled run after the wait aborts, without delivering twice", async () => {
		root = createTestDir();
		const runDir = join(root, "vf-abort");
		lastRunDir = runDir;
		mkdirSync(runDir, { recursive: true });
		writeVerifiedRunManifest(runDir, minimalManifest("vf-abort"));

		const controller = new AbortController();

		const waited = awaitLaunchedRun(
			{ name: "vf-run", task: "t", startTime: Date.now() },
			runDir,
			{ sessionId: "", sessionFile: undefined },
			controller.signal,
		);

		writeVerifiedRunManifest(runDir, minimalManifest("vf-abort", { state: "completed" }));
		controller.abort();

		const result = await waited;

		assert.equal(result.exitCode, 1);
		assert.match(result.summary, /is completed with no recorded result\./);
	});

	for (const first of ["operator", "agent"] as const) {
		void it(`gives the launching session the stop that was accepted first, here the ${first}'s, whatever its own record says`, async () => {
			root = createTestDir();
			const runDir = join(root, "vf-abort");
			lastRunDir = runDir;
			mkdirSync(runDir, { recursive: true });
			writeVerifiedRunManifest(runDir, minimalManifest("vf-abort", { state: "cancelled" }));
			const accepted = { by: "operator", note: "wrong branch", wake: false } as const;
			const late = { by: "operator", note: "too late", wake: false } as const;
			const launched: Parameters<typeof awaitLaunchedRun>[0] = { name: "vf-run", task: "t", startTime: Date.now() };

			requestVerifiedRunCancel(runDir, first === "operator" ? accepted : undefined);
			requestVerifiedRunCancel(runDir, late);
			launched.operatorStop = late;
			await awaitLaunchedRun(launched, runDir, { sessionId: "", sessionFile: undefined }, new AbortController().signal);
			assert.deepEqual(launched.operatorStop, first === "operator" ? accepted : undefined);
		});
	}

	void it("rethrows the abort, not the later read error, when the run's record is gone in the grace window", async () => {
		root = createTestDir();
		const runDir = join(root, "vf-abort2");
		mkdirSync(runDir, { recursive: true });
		writeVerifiedRunManifest(runDir, minimalManifest("vf-abort2"));

		const controller = new AbortController();

		const waited = awaitLaunchedRun(
			{ name: "vf-run", task: "t", startTime: Date.now() },
			runDir,
			{ sessionId: "", sessionFile: undefined },
			controller.signal,
		);

		rmSync(verifiedRunFilePaths(runDir).manifest);
		controller.abort();

		await assert.rejects(waited, /wait aborted/);
	});
});

void describe("delivery lease exclusive-create", () => {
	let root = "";
	let lastRunDir = "";

	afterEach(() => {
		if (root) {
			if (lastRunDir) chmodSync(lastRunDir, 0o755);
			rmSync(root, { recursive: true, force: true });
			root = "";
			lastRunDir = "";
		}
	});

	void it("rethrows non-EEXIST lease write failures instead of reporting a lost race", () => {
		root = createTestDir();
		const runDir = join(root, "vf-eacces");
		lastRunDir = runDir;
		mkdirSync(runDir, { recursive: true });
		writeVerifiedRunManifest(runDir, minimalManifest("vf-eacces"));
		chmodSync(runDir, 0o555);

		assert.throws(
			() => acquireVerifiedRunDeliveryLease(runDir, { sessionId: "session-origin", expectedGeneration: 1 }),
			/EACCES|permission denied/i,
		);
	});
});
