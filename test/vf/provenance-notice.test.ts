import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { isJsonObject } from "../../src/session/session-json.ts";
import { resetSpawnWidthForTest } from "../../src/runtime/spawn-width.ts";
import { resetSubagentStateForTest } from "../../src/runtime/wiring.ts";
import { adoptVerifiedRuns } from "../../src/vf/run/adopt.ts";
import { verifiedRunsBaseDir } from "../../src/vf/run/launch.ts";
import { writeVerifiedRunManifest } from "../../src/vf/run/types.ts";
import { recordingParent } from "../runtime/parent-messages.ts";
import { assert, createTestDir, sleep } from "../support/index.ts";
import { storedHandedBackManifest, storedLegacyManifest, writeStoredVerifiedRun } from "../support/verified-runs.ts";

/**
 * The provenance notice a non-recipient session gets for a verified run in
 * its repository: once per run and session process, never the report. A
 * version-4 run hands its winner back on a branch (plan decision 16), so the
 * notice names that branch and says nothing was staged; a legacy (version 3)
 * run that staged its winner keeps the old staged notice. Driven by stored
 * run records, as the current and the legacy writers leave them on disk.
 */

const STORED_RUN_ID = "vf-stored-notice";

/** The branch `storedHandedBackManifest` hands back for `STORED_RUN_ID`. */
const WINNER_BRANCH = "pi-subagents/vf/stored-notice/w1";

const cleanup: string[] = [];

afterEach(() => {
	resetSubagentStateForTest();
	resetSpawnWidthForTest();

	for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repository folder and a private artifact root, so the run records are this test's alone. */
function storedRunRepo(): string {
	const repo = createTestDir();
	mkdirSync(join(repo, ".git"), { recursive: true });
	const artifactRoot = createTestDir();
	process.env.PI_ARTIFACT_PROJECT_ROOT = artifactRoot;
	cleanup.push(repo, artifactRoot);

	return repo;
}

void describe("verified-run provenance notice", () => {
	void it("sends the provenance notice once per session process", async () => {
		const repo = storedRunRepo();
		const record = storedHandedBackManifest(STORED_RUN_ID, repo);
		const runDir = writeStoredVerifiedRun(verifiedRunsBaseDir(repo), STORED_RUN_ID, record);
		const { pi, sent } = recordingParent();

		const first = await adoptVerifiedRuns(pi, repo, { sessionId: "session-stranger" });
		assert.equal(first.find((entry) => entry.runDir === runDir)?.action, "awaiting-origin");
		assert.equal(sent.length, 1);
		const notice = sent[0];
		assert.equal(notice.options?.triggerTurn, false, "a notice never starts a turn");
		assert.ok(notice.content.includes(`branch \`${WINNER_BRANCH}\``), "the notice names the handed-back branch");
		assert.match(notice.content, /nothing was staged/i);
		assert.doesNotMatch(notice.content, /git diff --staged/, "a version-4 run staged nothing to inspect");
		assert.doesNotMatch(notice.content, /Final report/, "a non-recipient never receives the report");

		// A repeated session_start in the same process (reload/replacement)
		// must not repeat the notice.
		const second = await adoptVerifiedRuns(pi, repo, { sessionId: "session-stranger" });
		assert.equal(second.find((entry) => entry.runDir === runDir)?.action, "awaiting-origin");
		assert.equal(sent.length, 1, "no duplicate notice within one process");
	});

	void it("sends no provenance notice for a version-4 run that handed back no winner", async () => {
		const repo = storedRunRepo();
		const record = storedHandedBackManifest("vf-stored-no-winner", repo);
		const attempts = record.result?.attempts;
		assert.ok(attempts, "the stored version-4 record lists its final attempt captures");
		record.state = "failed";
		record.result = {
			ok: false,
			selection: null,
			failure: { code: "insufficient-distinct-candidates", message: "only one distinct attempt" },
			apply: null,
			handoff: null,
			attempts,
			artifacts: { traces: [], report: "winner-report.md", ranking: "ranking.json" },
			elapsedMs: 1,
			finishedAt: record.updatedAt,
		};
		const runDir = writeStoredVerifiedRun(verifiedRunsBaseDir(repo), record.runId, record);
		const { pi, sent } = recordingParent();

		const adopted = await adoptVerifiedRuns(pi, repo, { sessionId: "session-stranger" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "awaiting-origin");
		assert.equal(sent.length, 0, "no branch was handed back, so there is nothing to point a stranger at");
	});

	void it("keeps the staged provenance notice for a legacy run that staged its winner", async () => {
		const repo = storedRunRepo();
		const runId = "vf-legacy-staged";

		const record = storedLegacyManifest(runId, 3, { calls: 2, inputTokens: 1, outputTokens: 1 }, { sourceRepo: repo });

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

		const runDir = writeStoredVerifiedRun(verifiedRunsBaseDir(repo), runId, record);
		const { pi, sent } = recordingParent();

		const adopted = await adoptVerifiedRuns(pi, repo, { sessionId: "session-stranger" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "awaiting-origin");
		assert.equal(sent.length, 1);
		assert.match(sent[0].content, /A detached supervisor staged this run's winner in this repository/);
		assert.match(sent[0].content, /Inspect `git diff --staged`/);
		assert.doesNotMatch(sent[0].content, /Final report/);
	});

	void it("notifies an observer when its watched run hands back a winner", async () => {
		const repo = storedRunRepo();
		const finished = storedHandedBackManifest(STORED_RUN_ID, repo);

		// The same run while its supervisor (this live process) still drives it.
		const runDir = writeStoredVerifiedRun(verifiedRunsBaseDir(repo), STORED_RUN_ID, {
			...finished,
			state: "running",
			lease: { pid: process.pid, label: "node", startedAt: finished.createdAt, heartbeatAt: finished.createdAt },
			result: null,
		});

		const { pi, sent } = recordingParent();

		const adopted = await adoptVerifiedRuns(pi, repo, { sessionId: "session-stranger" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "watching");
		assert.equal(sent.length, 0, "nothing is sent while the run is live");

		writeVerifiedRunManifest(runDir, finished);
		const deadline = Date.now() + 10_000;

		while (sent.length === 0 && Date.now() < deadline) {
			// oxlint-disable-next-line no-await-in-loop -- poll: each message check must follow the previous sleep.
			await sleep(100);
		}

		assert.equal(sent.length, 1, "the observer learns its watched run handed back a winner");
		assert.equal(sent[0].options?.triggerTurn, false, "a notice never starts a turn");
		assert.ok(sent[0].content.includes(`branch \`${WINNER_BRANCH}\``), "the notice names the handed-back branch");
		assert.doesNotMatch(sent[0].content, /Final report/, "an observer never receives the report");
	});
});
