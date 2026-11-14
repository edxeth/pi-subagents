import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { resetSubagentStateForTest, runningSubagents } from "../../src/runtime/wiring.ts";
import { adoptVerifiedRuns } from "../../src/vf/run/adopt.ts";
import { verifiedRunToSubagentResult } from "../../src/vf/run/launch-delivery.ts";
import { verifiedRunsBaseDir } from "../../src/vf/run/launch.ts";
import { respawnVerifiedSupervisor, retryVerifiedRunVerification } from "../../src/vf/run/client.ts";
import { isJsonObject } from "../../src/session/session-json.ts";
import { readVerifiedRunManifest } from "../../src/vf/run/types.ts";
import { recordingParent } from "../runtime/parent-messages.ts";
import { assert, createTestDir } from "../support/index.ts";
import { type ParentRuntime, reloadParentRuntime, startParentRuntime } from "../support/pi-parent-runtime.ts";
import { reapedIdentity } from "../support/process-fixtures.ts";
import { writeAgent } from "../support/worktree-launch.ts";
import { storedLegacyManifest, writeStoredVerifiedRun } from "../support/verified-runs.ts";

/**
 * LLM-as-a-Verifier attempts on child worktrees,
 * the part without a supervisor process: a run written before version 4
 * (which staged its winner into the parent checkout) still renders as
 * before, and this version refuses to drive it. The live supervisor half of
 * this contract (handoff, captures, removal only when final, replacement,
 * cancellation) is in attempt-handoff-live.test.ts.
 */

/** A legacy (version 3) run record on disk, adjusted by `mutate`. */
function writeLegacyRun(mutate: (record: ReturnType<typeof storedLegacyManifest>) => void): string {
	const runId = "vf-legacy-run-0001";
	const runDir = join(createTestDir(), "vf-runs", runId);
	mkdirSync(runDir, { recursive: true });
	const record = storedLegacyManifest(runId, 3, { calls: 2, inputTokens: 1, outputTokens: 1 });

	mutate(record);
	writeFileSync(join(runDir, "manifest.json"), `${JSON.stringify(record, null, "\t")}\n`);

	for (const name of ["s1.jsonl", "s2.jsonl"]) writeFileSync(join(runDir, name), "");

	return runDir;
}

/** The legacy refusal: it names the run, its version, its folders, and its branches. */
const legacyError = (action: RegExp) => (error: Error) => {
	assert.match(error.message, action);
	assert.match(error.message, /run vf-legacy-run-0001 has run-record version 3/);
	assert.match(error.message, /\/w1, \/w2/);
	assert.match(error.message, /vf-1, vf-2/);

	return true;
};

afterEach(() => {
	resetSubagentStateForTest();
});

/** The notices of `runtime` about the stored legacy run. */
function refusals(runtime: ParentRuntime) {
	return runtime.notices.filter((notice) => notice.message.includes("vf-legacy-run-0001"));
}

/** A legacy (version 3) run of a fresh repository whose supervisor is gone, stored where that repository's sessions adopt it. */
async function storeOrphanedLegacyRun(): Promise<{ repo: string; runDir: string }> {
	const dead = await reapedIdentity();
	const repo = createTestDir();
	mkdirSync(join(repo, ".git"), { recursive: true });
	process.env.PI_ARTIFACT_PROJECT_ROOT = createTestDir();
	const runId = "vf-legacy-run-0001";
	const record = storedLegacyManifest(runId, 3, { calls: 2, inputTokens: 1, outputTokens: 1 }, { sourceRepo: repo });
	record.state = "running";
	record.result = null;
	record.lease = { pid: dead.pid, label: "node", startedAt: "x", heartbeatAt: "x" };

	return { repo, runDir: writeStoredVerifiedRun(verifiedRunsBaseDir(repo), runId, record) };
}

void describe("legacy (version 2 and 3) runs under version-4 code", () => {
	void it("renders a legacy staged outcome as before", () => {
		const runDir = writeLegacyRun((record) => {
			// The old supervisor is alive (this process) and staged the winner.
			record.lease = { pid: process.pid, label: "node", startedAt: "x", heartbeatAt: "x" };
			const result = record.result;
			assert.ok(isJsonObject(result), "the stored legacy record has a result");
			result.apply = {
				applied: true,
				code: "applied",
				message: "staged",
				treeHash: "t",
				worktreesRemoved: true,
				finishedAt: "x",
			};
		});

		const manifest = readVerifiedRunManifest(runDir);
		const result = verifiedRunToSubagentResult(manifest, runDir, { name: "vf-run", task: "t" }, Date.now());
		assert.match(result.summary, /winner changes staged — inspect `git diff --staged`/);
		assert.match(result.summary, /git reset --hard base/);
		assert.doesNotMatch(result.summary, /Worktree handoff|handed back/);
	});

	void it("refuses a replacement supervisor and a verification retry, naming the run, version, folders, and branches", async () => {
		const dead = await reapedIdentity();

		const running = writeLegacyRun((record) => {
			record.state = "running";
			record.result = null;
			record.lease = { pid: dead.pid, label: "node", startedAt: "x", heartbeatAt: "x" };
		});

		assert.throws(() => respawnVerifiedSupervisor(running), legacyError(/Cannot replace the supervisor/));

		const halted = writeLegacyRun((record) => {
			record.state = "failed";
			record.result = {
				ok: false,
				selection: null,
				failure: { code: "verifier-failed", message: "verifier exploded" },
				apply: null,
				artifacts: { traces: [], report: "winner-report.md", ranking: "ranking.json" },
				elapsedMs: 1,
				finishedAt: "x",
			};
		});

		assert.throws(() => retryVerifiedRunVerification(halted), legacyError(/Cannot retry verification/));
		assert.equal(readVerifiedRunManifest(halted).state, "failed", "the refused retry changed nothing");
	});

	void it("shows the refused replacement at session start once per session and watches no run that cannot finish", async () => {
		const { repo, runDir } = await storeOrphanedLegacyRun();
		const { pi, sent } = recordingParent();
		const notices: string[] = [];

		const notify = (message: string) => {
			notices.push(message);

			return true;
		};

		const first = await adoptVerifiedRuns(pi, repo, { sessionId: "session-a", notify });
		assert.equal(first.find((entry) => entry.runDir === runDir)?.action, "legacy-refused");
		assert.equal(notices.length, 1, "the refusal is shown");
		legacyError(/Cannot replace the supervisor/)(new Error(notices[0]));
		assert.ok(notices[0].includes(repo), "the notice names the repository to clean up in");
		assert.equal(sent.length, 0, "the notice is not a message to the model");
		assert.equal(
			[...runningSubagents.values()].some((running) => running.verifiedRunDir === runDir),
			false,
			"no watcher waits for a run that can never finish",
		);

		// A repeated session_start of the same session (reload) does not repeat it; another session sees it once.
		await adoptVerifiedRuns(pi, repo, { sessionId: "session-a", notify });
		assert.equal(notices.length, 1, "once per session");
		await adoptVerifiedRuns(pi, repo, { sessionId: "session-b", notify });
		assert.equal(notices.length, 2, "another session is told too");
		assert.equal(readVerifiedRunManifest(runDir).state, "running", "the refused replacement changed nothing");
	});

	void it("counts a refusal as shown only once the notice reached the session", async () => {
		const { repo, runDir } = await storeOrphanedLegacyRun();
		const { pi } = recordingParent();
		const notices: string[] = [];
		let screen = false;

		// A session whose context went stale cannot show it; the next start of the same session can.
		const notify = (message: string) => {
			if (!screen) return false;
			notices.push(message);

			return true;
		};

		const stale = await adoptVerifiedRuns(pi, repo, { sessionId: "session-a", notify });
		assert.equal(stale.find((entry) => entry.runDir === runDir)?.action, "legacy-refused");
		screen = true;
		await adoptVerifiedRuns(pi, repo, { sessionId: "session-a", notify });
		await adoptVerifiedRuns(pi, repo, { sessionId: "session-a", notify });
		assert.equal(notices.length, 1, "shown once, by the first start that could show it");
	});

	void it("keeps a shown refusal shown across a reload, which evaluates the extension afresh", async () => {
		const { repo } = await storeOrphanedLegacyRun();
		const sessionManager = SessionManager.inMemory(repo);
		const agentDir = createTestDir();
		// The extension registers nothing without a named agent: give it one in this test's own config root,
		// so the result does not depend on the agents in the developer's ~/.pi/agent (test/support/env.ts restores the variable).
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeAgent(join(agentDir, "agents"), "worker", "description: Works");

		const first = await startParentRuntime(repo, agentDir, sessionManager, "startup");
		assert.equal(refusals(first).length, 1, "the first load shows the refusal");
		assert.equal(refusals(first)[0]?.type, "warning");
		const reloaded = await reloadParentRuntime(first, repo, agentDir, sessionManager);

		try {
			assert.equal(refusals(reloaded).length, 0, "the reloaded extension does not show it again to the same session");
		} finally {
			await reloaded.runner.emit({ type: "session_shutdown", reason: "quit" });
		}
	});
});
