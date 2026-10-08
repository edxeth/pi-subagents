import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { JsonObject } from "../../src/session/session-json.ts";
import {
	acquireVerifiedRunDeliveryLease,
	writeVerifiedRunManifest,
	type VerifiedRunManifest,
} from "../../src/vf/run/types.ts";
import { waitForVerifiedOutcome } from "../../src/vf/run/launch-delivery.ts";
import { verifiedRunToSubagentResult } from "../../src/vf/run/launch-delivery.ts";
import { outcomeErrorMessage, type BodyOutcome } from "../../src/vf/supervisor/outcome-message.ts";
import { verifiedRunFilePaths } from "../../src/vf/run/types.ts";
import { assert, createTestDir } from "../support/index.ts";

/**
 * Pure result shapes of the verified fan-out pipeline: the supervisor's
 * terminal error message mapping, the single SubagentResult conversion, and
 * the launch-side abort grace window. No supervisor processes involved.
 */

const MANIFEST_TIME = "2026-08-22T00:00:00.000Z";

function manifestRequest(): VerifiedRunManifest["request"] {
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
	};
}

function minimalManifest(runId: string, overrides: Partial<JsonObject> = {}): VerifiedRunManifest {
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
	};
}

void describe("outcomeErrorMessage", () => {
	void it("maps every terminal body outcome to its message, clean exits to undefined", () => {
		assert.equal(outcomeErrorMessage({ kind: "cancelled" }, 45_000), "cancelled");
		assert.equal(outcomeErrorMessage({ kind: "timeout", timeoutMs: 45_000 }, 45_000), "body timed out after 45000ms");
		// A cancelled-then-timed-out race can record the sentinel deadline; the
		// configured limit is what the message renders.
		assert.equal(outcomeErrorMessage({ kind: "timeout", timeoutMs: 0 }, undefined), "body timed out after 0ms");
		assert.equal(
			outcomeErrorMessage({ kind: "exit", code: null, signal: null, spawnError: "spawn ENOENT" }, 45_000),
			"body spawn failed: spawn ENOENT",
		);
		assert.equal(outcomeErrorMessage({ kind: "exit", code: 3, signal: null }, 45_000), "body exited with code 3");
		assert.equal(outcomeErrorMessage({ kind: "exit", code: 0, signal: "SIGKILL" }, 45_000), "body killed by SIGKILL");
		assert.equal(outcomeErrorMessage({ kind: "exit", code: 0, signal: null }, 45_000), undefined);
	});

	void it("keeps BodyOutcome kinds distinct for the union shape", () => {
		const outcome: BodyOutcome = { kind: "exit", code: 1, signal: "SIGTERM" };
		assert.equal(outcome.kind, "exit");
	});
});

void describe("verifiedRunToSubagentResult shapes", () => {
	const runDir = "/vf-runs/vf-shape";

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

void describe("waitForVerifiedOutcome abort grace", () => {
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

		const waited = waitForVerifiedOutcome(
			runDir,
			"vf-abort",
			{ name: "vf-run", title: "VF abort", agent: "tester", task: "t" },
			Date.now(),
			{
				signal: controller.signal,
				reservedSlots: 0,
				origin: { sessionId: null, sessionFile: null },
			},
		);

		// Terminalize inside the grace window, then stop the watch.
		writeVerifiedRunManifest(runDir, minimalManifest("vf-abort", { state: "completed" }));
		controller.abort();

		const result = await waited;

		assert.equal(result.exitCode, 1);
		assert.match(result.summary, /is completed with no recorded result\./);
	});

	void it("rethrows the original error when the grace window stays unsettled", async () => {
		root = createTestDir();
		const runDir = join(root, "vf-abort2");
		mkdirSync(runDir, { recursive: true });
		// A missing manifest makes both waits fail fast instead of polling.
		rmSync(verifiedRunFilePaths(runDir).manifest, { force: true });

		const controller = new AbortController();

		const waited = waitForVerifiedOutcome(
			runDir,
			"vf-abort2",
			{ name: "vf-run", title: "VF abort", agent: "tester", task: "t" },
			Date.now(),
			{
				signal: controller.signal,
				reservedSlots: 0,
				origin: { sessionId: null, sessionFile: null },
			},
		);

		controller.abort();

		await assert.rejects(() => waited);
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
			() => acquireVerifiedRunDeliveryLease(runDir, { sessionId: "session-origin" }),
			/EACCES|permission denied/i,
		);
	});
});
