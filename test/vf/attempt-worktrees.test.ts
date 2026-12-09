import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
	createAttemptWorktrees,
	describeAttemptSource,
	type PlannedAttempt,
	planAttempts,
	takeAttemptLaunchSnapshot,
} from "../../src/vf/run/attempt-provision.ts";
import { ChildWorktreeError } from "../../src/worktree/errors.ts";
import { captureWorktree } from "../../src/worktree/capture.ts";
import { createChildWorktree } from "../../src/worktree/create.ts";
import {
	childWorktreePath,
	describeCheckout,
	isVfAttemptBranchOf,
	listProtectedRoots,
	repositoryKey,
	vfAttemptBranchName,
} from "../../src/worktree/paths.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { snapshotCheckout } from "../../src/worktree/snapshot.ts";
import { createCommittedRepository, gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";

const AGENT = "vf-worker";

const RUN_ID = "vf-20261023-101530-ab12cd34";

const RUN = { id: RUN_ID, title: "Login redirect fix" };

const CHILD_ID = "0a1b2c3d4e5f";

interface Parent {
	outer: string;
	repo: string;
	root: string;
}

function startParent() {
	const outer = realpathSync(createTestDir());
	const repo = createCommittedRepository(join(outer, "repo"), { "a.txt": "alpha\n", ".gitignore": "*.env\n" });

	return { outer, repo, root: join(outer, "agent", "worktrees") } satisfies Parent;
}

async function createAttempt(parent: Parent, index: number, childId = CHILD_ID) {
	const checkout = await describeCheckout(parent.repo);
	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });

	return createChildWorktree({
		checkout,
		snapshotCommit: snapshot.commit,
		root: parent.root,
		childId,
		agent: AGENT,
		branch: vfAttemptBranchName(RUN, index),
		record: {
			childSessionId: `${childId}-session`,
			childId,
			agent: AGENT,
			parentRoot: checkout.topLevel,
			relativeCwd: "",
			owner: { kind: "vf-run", runId: RUN_ID, runDir: join(parent.outer, "verified-runs", RUN_ID) },
		},
		protectedRoots: await listProtectedRoots(checkout.topLevel),
	});
}

void describe("VF attempt branch names", () => {
	void it("names attempt branches verifier/<title slug>-<run suffix>/attempt-<i>", () => {
		const cases: Array<[title: string, expected: string]> = [
			["Login redirect fix", "verifier/login-redirect-fix-ab12cd34/attempt-2"],
			["  Fix: the `~^:?*[\\ parser..lock  ", "verifier/fix-the-parser-lock-ab12cd34/attempt-2"],
			["Überprüfe API-Änderung", "verifier/uberprufe-api-anderung-ab12cd34/attempt-2"],
			["日本語のタイトル", "verifier/run-ab12cd34/attempt-2"],
			["", "verifier/run-ab12cd34/attempt-2"],
			[
				"Rewrite the session restore path to survive a torn manifest write",
				"verifier/rewrite-the-session-restore-path-to-ab12cd34/attempt-2",
			],
			[`${"a".repeat(45)} tail`, `verifier/${"a".repeat(40)}-ab12cd34/attempt-2`],
		];

		for (const [title, expected] of cases) {
			assert.equal(vfAttemptBranchName({ id: RUN_ID, title }, 2), expected, `title ${JSON.stringify(title)}`);
		}
	});

	void it("matches an attempt branch to its run and index in the current and the earlier form", () => {
		const branch = vfAttemptBranchName(RUN, 2);

		assert.equal(isVfAttemptBranchOf(branch, RUN_ID, 2), true);
		assert.equal(isVfAttemptBranchOf("pi-subagents/vf/20261023-101530-ab12cd34/w2", RUN_ID, 2), true);
		assert.equal(isVfAttemptBranchOf(branch, RUN_ID, 1), false);
		assert.equal(isVfAttemptBranchOf(branch, "vf-20261023-101530-ffffffff", 2), false);
		assert.equal(isVfAttemptBranchOf("pi-subagents/vf/20261023-101530-ab12cd34/w2", RUN_ID, 12), false);
		assert.equal(isVfAttemptBranchOf("verifier/x-ab12cd34/attempt-12", RUN_ID, 2), false);
	});

	void it("gives a valid, bounded branch for any title", () => {
		const scratch = createTestDir();

		fc.assert(
			fc.property(fc.string({ unit: "binary", maxLength: 120 }), fc.integer({ min: 1, max: 99 }), (title, index) => {
				const branch = vfAttemptBranchName({ id: RUN_ID, title }, index);
				const match = /^verifier\/([a-z0-9-]+)-ab12cd34\/attempt-(\d+)$/.exec(branch);

				assert.ok(match, branch);
				assert.ok(match[1].length <= 40, branch);
				assert.equal(Number(match[2]), index);
				assert.equal(gitLine(scratch, ["check-ref-format", "--branch", branch]), branch);
			}),
			{ numRuns: 60 },
		);
	});
});

void describe("VF attempt worktrees (real git)", () => {
	isolateGitForSuite();

	void it("creates an attempt from the launch snapshot of a dirty parent, on its attempt branch, owned by its run", async () => {
		const parent = startParent();
		writeFileSync(join(parent.repo, "a.txt"), "alpha, edited\n");
		writeFileSync(join(parent.repo, "staged.txt"), "staged\n");
		gitOut(parent.repo, ["add", "staged.txt"]);
		writeFileSync(join(parent.repo, "untracked.txt"), "untracked\n");
		writeFileSync(join(parent.repo, "secret.env"), "KEY=1\n");
		const statusBefore = gitOut(parent.repo, ["status", "--porcelain"]);

		const created = await createAttempt(parent, 2);
		const commonDir = realpathSync(join(parent.repo, ".git"));

		assert.equal(created.branch, "verifier/login-redirect-fix-ab12cd34/attempt-2");
		assert.equal(created.worktreePath, childWorktreePath(parent.root, repositoryKey(commonDir), CHILD_ID));
		assert.equal(gitLine(created.worktreePath, ["symbolic-ref", "--short", "HEAD"]), created.branch);
		assert.equal(readFileSync(join(created.worktreePath, "a.txt"), "utf8"), "alpha, edited\n");
		assert.equal(readFileSync(join(created.worktreePath, "staged.txt"), "utf8"), "staged\n");
		assert.equal(readFileSync(join(created.worktreePath, "untracked.txt"), "utf8"), "untracked\n");
		assert.equal(existsSync(join(created.worktreePath, "secret.env")), false, "ignored files are not in the snapshot");
		assert.equal(gitOut(parent.repo, ["status", "--porcelain"]), statusBefore, "the parent checkout is unchanged");

		const record = await readRecord(created.recordsFolder);

		assert.deepEqual(record.owner, {
			kind: "vf-run",
			runId: RUN_ID,
			runDir: join(parent.outer, "verified-runs", RUN_ID),
		});
		assert.equal(record.branch, created.branch);
		assert.equal(record.childId, CHILD_ID);
	});

	void it("takes the run's launch snapshot of a dirty parent as a commit on HEAD named for the launch", async () => {
		const parent = startParent();
		writeFileSync(join(parent.repo, "untracked.txt"), "untracked\n");
		const head = gitLine(parent.repo, ["rev-parse", "HEAD"]);

		const snapshot = await takeAttemptLaunchSnapshot(await describeAttemptSource(parent.repo), parent.root);
		const { commit } = snapshot.launchSnapshot;

		assert.equal(snapshot.head, head);
		assert.notEqual(commit, head, "the dirty parent makes the snapshot a commit of its own");
		assert.equal(gitLine(parent.repo, ["rev-parse", `${commit}^`]), head);
		assert.equal(gitLine(parent.repo, ["log", "-1", "--format=%s", commit]), "pi-subagents launch snapshot");
	});

	void it("captures a stopped attempt on its attempt branch and removes the folder, keeping the branch", async () => {
		const parent = startParent();
		const created = await createAttempt(parent, 1);
		const snapshotCommit = created.record.snapshotCommit;
		writeFileSync(join(created.worktreePath, "change.txt"), "attempt change\n");

		const outcome = await captureWorktree({
			worktreePath: created.worktreePath,
			branch: created.branch,
			expectedTip: snapshotCommit,
			agent: AGENT,
			childId: CHILD_ID,
			commonDir: join(parent.repo, ".git"),
			attempt: { runId: RUN_ID, index: 1, branch: vfAttemptBranchName(RUN, 1) },
		});

		assert.equal(outcome.kind, "removed", JSON.stringify(outcome));
		assert.equal(existsSync(created.worktreePath), false);
		assert.equal(gitLine(parent.repo, ["rev-parse", created.branch]), outcome.captureCommit);
		assert.equal(gitLine(parent.repo, ["show", `${created.branch}:change.txt`]), "attempt change");
	});

	void it("refuses to capture an attempt whose branch is not the attempt branch its run record names", async () => {
		const parent = startParent();
		const created = await createAttempt(parent, 1);
		writeFileSync(join(created.worktreePath, "change.txt"), "attempt change\n");

		const input = {
			worktreePath: created.worktreePath,
			branch: created.branch,
			expectedTip: created.record.snapshotCommit,
			agent: AGENT,
			childId: CHILD_ID,
			commonDir: join(parent.repo, ".git"),
		};

		const otherAttempts = [
			undefined,
			{ runId: RUN_ID, index: 1, branch: vfAttemptBranchName(RUN, 2) },
			{ runId: "vf-other", index: 1, branch: vfAttemptBranchName({ id: "vf-other", title: RUN.title }, 1) },
			{ runId: RUN_ID, index: 2, branch: created.branch },
			{ runId: "vf-other", index: 1, branch: created.branch },
		];

		for (const attempt of otherAttempts) {
			// oxlint-disable-next-line no-await-in-loop -- each refusal must leave the same state for the next one.
			const outcome = await captureWorktree({ ...input, attempt });

			assert.equal(outcome.kind, "kept", JSON.stringify(outcome));
			assert.match(outcome.kind === "kept" ? outcome.reason : "", /not the child branch/);
			assert.equal(gitLine(parent.repo, ["rev-parse", created.branch]), created.record.snapshotCommit);
		}

		assert.equal(readFileSync(join(created.worktreePath, "change.txt"), "utf8"), "attempt change\n");
	});

	void it("saves an attempt that left its branch on an attempt rescue branch and keeps the folder", async () => {
		const parent = startParent();
		const created = await createAttempt(parent, 3);
		gitOut(created.worktreePath, ["switch", "--quiet", "-c", "user-branch"]);
		writeFileSync(join(created.worktreePath, "change.txt"), "off-branch change\n");

		const outcome = await captureWorktree({
			worktreePath: created.worktreePath,
			branch: created.branch,
			expectedTip: created.record.snapshotCommit,
			agent: AGENT,
			childId: CHILD_ID,
			commonDir: join(parent.repo, ".git"),
			attempt: { runId: RUN_ID, index: 3, branch: vfAttemptBranchName(RUN, 3) },
		});

		assert.equal(outcome.kind, "rescued", JSON.stringify(outcome));
		assert.equal(outcome.kind === "rescued" ? outcome.rescueBranch : "", `${created.branch}-rescue-1`);
		assert.equal(existsSync(created.worktreePath), true);
		assert.equal(gitLine(parent.repo, ["rev-parse", created.branch]), created.record.snapshotCommit);
	});
});

async function planTwoAttempts(parent: Parent, runId: string) {
	const checkout = await describeAttemptSource(parent.repo);
	const snapshot = await takeAttemptLaunchSnapshot(checkout, parent.root);

	const plans = await planAttempts(
		snapshot.launchSnapshot,
		{ id: runId, title: "Two attempts" },
		join(parent.outer, "sessions"),
		2,
	);

	const input = {
		checkout,
		snapshot: snapshot.launchSnapshot,
		attempts: plans,
		agent: AGENT,
		owner: { runId, runDir: join(parent.outer, "verified-runs", runId) },
		sessionId: "parent-session",
	};

	return { plans, input };
}

function registeredWorktrees(repo: string) {
	return gitOut(repo, ["worktree", "list", "--porcelain"]);
}

function branchExists(repo: string, branch: string) {
	return gitOut(repo, ["branch", "--list", branch]).trim() !== "";
}

function assertDiscarded(repo: string, plan: PlannedAttempt) {
	assert.equal(existsSync(plan.worktreePath), false, `w${plan.index} folder ${plan.worktreePath}`);
	assert.equal(registeredWorktrees(repo).includes(plan.worktreePath), false, `w${plan.index} registration`);
	assert.equal(branchExists(repo, plan.branch), false, `w${plan.index} branch ${plan.branch}`);
	assert.equal(existsSync(plan.recordsFolder), false, `w${plan.index} records folder`);
}

void describe("VF attempt creation that fails part-way (real git)", () => {
	isolateGitForSuite();

	void it("discards the earlier attempt when a foreign folder blocks a later one, and leaves the foreign folder alone", async () => {
		const parent = startParent();
		const { plans, input } = await planTwoAttempts(parent, "vf-partial-foreign");
		const [first, second] = plans;
		mkdirSync(second.worktreePath, { recursive: true });
		writeFileSync(join(second.worktreePath, "foreign.txt"), "not pi-subagents' folder\n");

		await assert.rejects(
			createAttemptWorktrees(input),
			(error) => error instanceof ChildWorktreeError && error.code === "worktree-folder-exists",
		);

		assertDiscarded(parent.repo, first);
		assert.equal(readFileSync(join(second.worktreePath, "foreign.txt"), "utf8"), "not pi-subagents' folder\n");
		assert.equal(registeredWorktrees(parent.repo).includes(second.worktreePath), false);
		assert.equal(branchExists(parent.repo, second.branch), false, "no branch was made for the blocked attempt");
		assert.equal(existsSync(second.recordsFolder), false, "the failed attempt's claim and records are gone");
	});

	void it("keeps an earlier attempt Git refuses to remove, with its branch and record, and names it in the error", async () => {
		const parent = startParent();
		const { plans, input } = await planTwoAttempts(parent, "vf-partial-refused");
		const [first, second] = plans;
		const leftBehind = join(first.worktreePath, "left-by-hook.txt");
		const hook = join(parent.repo, ".git", "hooks", "post-checkout");
		writeFileSync(
			hook,
			`#!/bin/sh\nif [ "$(pwd -P)" = ${JSON.stringify(second.worktreePath)} ]; then\n` +
				`  echo untracked > ${JSON.stringify(leftBehind)}\n  echo "post-checkout refused by the test" >&2\n  exit 1\nfi\nexit 0\n`,
		);
		chmodSync(hook, 0o755);

		await assert.rejects(createAttemptWorktrees(input), (error) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /post-checkout refused by the test/);
			assert.match(error.message, /discarding the attempt worktrees also failed/);
			assert.ok(error.message.includes(first.worktreePath), error.message);
			assert.ok(error.message.includes(`the branch ${first.branch}`), error.message);

			return true;
		});

		assert.equal(existsSync(leftBehind), true);
		assert.equal(registeredWorktrees(parent.repo).includes(first.worktreePath), true, "still registered");
		assert.equal(branchExists(parent.repo, first.branch), true, "its branch stays");
		const record = await readRecord(first.recordsFolder);
		assert.equal(record.worktreePath, first.worktreePath);
		assert.equal(record.branch, first.branch);
		assert.equal(existsSync(join(first.recordsFolder, "claim")), false, "its claim is released");

		assertDiscarded(parent.repo, second);
	});
});
