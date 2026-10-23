import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { verifiedRunToSubagentResult } from "../../src/vf/run/launch-delivery.ts";
import { respawnVerifiedSupervisor, retryVerifiedRunVerification } from "../../src/vf/run/client.ts";
import { isJsonObject } from "../../src/session/session-json.ts";
import { readVerifiedRunManifest } from "../../src/vf/run/types.ts";
import { assert, createTestDir } from "../support/index.ts";
import { reapedIdentity } from "../support/process-fixtures.ts";
import { storedLegacyManifest } from "../support/verified-runs.ts";

/**
 * Plan decision 16 and AC 10: LLM-as-a-Verifier attempts on child worktrees,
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

void describe("legacy (version 2 and 3) runs under decision 16", () => {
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
});
