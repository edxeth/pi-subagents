import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { writeVerifiedRunManifest, type VerifiedRunManifest } from "../../src/vf/run/types.ts";
import { createChildWorktree, type CreatedWorktree } from "../../src/worktree/create.ts";
import { describeCheckout, listProtectedRoots, vfAttemptBranchName } from "../../src/worktree/paths.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { snapshotCheckout } from "../../src/worktree/snapshot.ts";
import { sweepLeftoverWorktrees, type SweepNotice } from "../../src/worktree/sweep.ts";
import { createCommittedRepository, gitLine, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";
import {
	type FixtureIdentity,
	killFixtureGroups,
	reapedIdentity,
	startSleeperGroup,
} from "../support/process-fixtures.ts";
import { liveClaimant } from "../support/worktree-records.ts";

/**
 * The leftover sweep on LLM-as-a-Verifier attempts (plan decision 16, AC 10
 * "a sweep while the run is not final"): attempt folders stay while the run
 * record is not final, whatever the supervisor's process state; once it is
 * final, the normal rule applies (capture when proven stopped, remove, never
 * delete a branch).
 */

const AGENT = "vf-worker";

const RUN_ID = "vf-20261023-sweep-0001";

interface Fixture {
	outer: string;
	repo: string;
	root: string;
	runDir: string;
	attempts: CreatedWorktree[];
}

async function startRun(count: number): Promise<Fixture> {
	const outer = realpathSync(createTestDir());
	const repo = createCommittedRepository(join(outer, "repo"), { "a.txt": "alpha\n" });
	const root = join(outer, "agent", "worktrees");
	const runDir = join(outer, "vf-runs", RUN_ID);
	mkdirSync(runDir, { recursive: true });
	const checkout = await describeCheckout(repo);
	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });
	const attempts: CreatedWorktree[] = [];

	for (let index = 1; index <= count; index += 1) {
		const childId = `a0000000000${index}`;

		// oxlint-disable-next-line no-await-in-loop -- Git worktree registrations are made one at a time.
		const created = await createChildWorktree({
			checkout,
			snapshotCommit: snapshot.commit,
			root,
			childId,
			agent: AGENT,
			branch: vfAttemptBranchName(RUN_ID, index),
			record: {
				childSessionId: `${childId}-session`,
				childId,
				agent: AGENT,
				parentRoot: checkout.topLevel,
				relativeCwd: "",
				owner: { kind: "vf-run", runId: RUN_ID, runDir },
			},
			// oxlint-disable-next-line no-await-in-loop -- see above.
			protectedRoots: await listProtectedRoots(checkout.topLevel),
		});

		writeFileSync(join(created.worktreePath, "change.txt"), `attempt ${index}\n`);
		attempts.push(created);
	}

	return { outer, repo, root, runDir, attempts };
}

/** A version-4 run record as the supervisor writes it, with one runtime entry per attempt identity. */
function writeRunRecord(
	fixture: Fixture,
	state: VerifiedRunManifest["state"],
	failureCode: string | null,
	identities: FixtureIdentity[],
): void {
	const now = new Date().toISOString();

	writeVerifiedRunManifest(fixture.runDir, {
		version: 4,
		runId: RUN_ID,
		createdAt: now,
		updatedAt: now,
		state,
		leaseId: "lease-sweep",
		lease: null,
		request: {
			kind: "verified-fanout",
			name: "vf-sweep",
			title: "VF sweep",
			piCommand: "pi",
			piCommandArgs: [],
			taskArtifact: join(fixture.runDir, "task.md"),
			taskPrompt: "task",
			sourceRepo: fixture.repo,
			baseCommit: gitLine(fixture.repo, ["rev-parse", "HEAD"]),
			launchSnapshot: {
				commit: fixture.attempts[0].record.snapshotCommit,
				commonDir: realpathSync(join(fixture.repo, ".git")),
				worktreeRoot: fixture.root,
				relativeCwd: "",
			},
			agent: AGENT,
			candidateCount: fixture.attempts.length,
			candidates: fixture.attempts.map((attempt, i) => ({
				index: i + 1,
				childId: attempt.record.childId,
				sessionFile: join(fixture.outer, `w${i + 1}.jsonl`),
				worktree: attempt.worktreePath,
				internalBranch: attempt.branch,
				args: [],
				env: {},
				launchEntryCount: 0,
			})),
			verifier: { model: "m", thinking: null, env: {}, criteriaPath: "/criteria.md" },
			env: {},
			parentSessionId: null,
			createdAt: now,
		},
		candidates: identities.map((identity, i) => ({
			index: i + 1,
			pid: identity.pid,
			pgid: identity.pgid,
			startedAt: now,
			exitCode: 0,
			exitSignal: null,
			settled: true,
		})),
		result:
			state === "running"
				? null
				: {
						ok: state === "completed",
						selection: null,
						failure: failureCode === null ? null : { code: failureCode, message: failureCode },
						apply: null,
						artifacts: { traces: [], report: "winner-report.md", ranking: "ranking.json" },
						elapsedMs: 1,
						finishedAt: now,
					},
	});
}

function sweep(fixture: Fixture): Promise<SweepNotice | null> {
	return sweepLeftoverWorktrees({
		cwd: fixture.repo,
		claimant: () => Promise.resolve(liveClaimant()),
		env: { PI_SUBAGENT_WORKTREE_DIR: fixture.root },
	});
}

async function assertKept(fixture: Fixture, attempt: CreatedWorktree, label: string): Promise<void> {
	assert.equal(readFileSync(join(attempt.worktreePath, "change.txt"), "utf8").length > 0, true, label);
	assert.equal(gitLine(fixture.repo, ["rev-parse", attempt.branch]), attempt.record.snapshotCommit, label);
	assert.deepEqual(await readRecord(attempt.recordsFolder), attempt.record, label);
	assert.equal(existsSync(join(attempt.recordsFolder, "claim")), false, `${label}: the claim is free`);
}

void describe("leftover sweep on VF attempts (decision 16)", () => {
	isolateGitForSuite();
	after(() => killFixtureGroups());

	void it("keeps every attempt folder while the run record is not final, whatever the supervisor's state", async () => {
		const fixture = await startRun(1);
		const [attempt] = fixture.attempts;
		const stopped = await reapedIdentity();

		// No run record at all (the supervisor never wrote one, or it was deleted): not final.
		assert.deepEqual(await sweep(fixture), { saved: [], kept: [], deletedRecords: [] });
		await assertKept(fixture, attempt, "missing run record");

		const notFinal: Array<[VerifiedRunManifest["state"], string | null]> = [
			// A supervisor that died mid-run: its run can still be replaced.
			["running", null],
			// A supervisor that exited after a retryable verifier failure: its run can still be retried.
			["failed", "degenerate-scores"],
			["failed", "verifier-failed"],
		];

		for (const [state, code] of notFinal) {
			writeRunRecord(fixture, state, code, [stopped]);
			// oxlint-disable-next-line no-await-in-loop -- each sweep must see the record written just before it.
			assert.deepEqual(await sweep(fixture), { saved: [], kept: [], deletedRecords: [] }, `${state} ${code}`);
			// oxlint-disable-next-line no-await-in-loop -- see above.
			await assertKept(fixture, attempt, `${state} ${code}`);
		}

		writeFileSync(join(fixture.runDir, "manifest.json"), "{ torn");
		assert.deepEqual(await sweep(fixture), { saved: [], kept: [], deletedRecords: [] });
		await assertKept(fixture, attempt, "unreadable run record");
	});

	void it("after the run is final, captures and removes stopped attempts, keeps a live one, and keeps every branch", async () => {
		for (const [state, code] of [
			["completed", null],
			["cancelled", "cancelled"],
			["failed", "insufficient-distinct-candidates"],
		] satisfies Array<[VerifiedRunManifest["state"], string | null]>) {
			// oxlint-disable-next-line no-await-in-loop -- one run at a time keeps the fixtures apart.
			const fixture = await startRun(2);
			const [stoppedAttempt, liveAttempt] = fixture.attempts;
			const live = startSleeperGroup();

			// oxlint-disable-next-line no-await-in-loop -- see above.
			writeRunRecord(fixture, state, code, [await reapedIdentity(), live]);

			// oxlint-disable-next-line no-await-in-loop -- see above.
			const notice = await sweep(fixture);

			assert.deepEqual(
				notice?.saved,
				[
					{
						childId: stoppedAttempt.record.childId,
						branch: stoppedAttempt.branch,
						worktreePath: stoppedAttempt.worktreePath,
						outcome: "removed",
					},
				],
				state,
			);
			assert.equal(existsSync(stoppedAttempt.worktreePath), false, state);
			assert.equal(gitLine(fixture.repo, ["show", `${stoppedAttempt.branch}:change.txt`]), "attempt 1", state);
			assert.equal(notice?.kept.length, 1, state);
			assert.match(notice?.kept[0]?.reason ?? "", /may still be running/, state);
			assert.equal(existsSync(liveAttempt.worktreePath), true, state);
			assert.equal(gitLine(fixture.repo, ["rev-parse", liveAttempt.branch]), liveAttempt.record.snapshotCommit);
		}
	});
});
