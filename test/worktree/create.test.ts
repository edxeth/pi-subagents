import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "node:test";
import { createChildWorktree, type CreateWorktreeInput, discardCreatedWorktree } from "../../src/worktree/create.ts";
import {
	childBranchName,
	childWorktreePath,
	type Checkout,
	describeCheckout,
	listProtectedRoots,
	repositoryKey,
} from "../../src/worktree/paths.ts";
import { acquireClaim, readRecord, recordsFolder } from "../../src/worktree/record.ts";
import { snapshotCheckout } from "../../src/worktree/snapshot.ts";
import { createCommittedRepository, gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";
import { assertChildWorktreeError, liveClaimant } from "../support/worktree-records.ts";

const AGENT = "writer";

const CHILD_ID = "0123456789ab";

const BRANCH = childBranchName(AGENT, CHILD_ID);

interface Parent {
	outer: string;
	repo: string;
	checkout: Checkout;
	/** The worktree root, outside the repository. */
	root: string;
	/** Where create.ts must put this child's worktree. */
	expectedFolder: string;
}

function write(root: string, relativePath: string, content: string): void {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

/** A committed repository below a fresh real-path folder, after `prepare` changed it, seen from `cwd`. */
async function startParent(
	files: Readonly<Record<string, string>>,
	prepare: (repo: string, outer: string) => void = () => {},
	cwd = "",
): Promise<Parent> {
	const outer = realpathSync(createTestDir());
	const repo = createCommittedRepository(join(outer, "repo"), files);
	prepare(repo, outer);
	const checkout = await describeCheckout(join(repo, cwd));
	const root = join(outer, "agent", "worktrees");

	return {
		outer,
		repo,
		checkout,
		root,
		expectedFolder: childWorktreePath(root, repositoryKey(checkout.commonDir), CHILD_ID),
	};
}

async function createInput(parent: Parent, overrides: Partial<CreateWorktreeInput> = {}): Promise<CreateWorktreeInput> {
	const snapshot = await snapshotCheckout(parent.checkout, { message: "pi-subagents launch snapshot" });

	return {
		checkout: parent.checkout,
		snapshotCommit: snapshot.commit,
		root: parent.root,
		childId: CHILD_ID,
		agent: AGENT,
		record: {
			childSessionId: "0123456789abcdef0123",
			childId: CHILD_ID,
			agent: AGENT,
			parentRoot: parent.checkout.topLevel,
			relativeCwd: parent.checkout.relativePath,
			owner: { kind: "session", sessionFile: join(parent.outer, "sessions", "parent.jsonl") },
		},
		protectedRoots: await listProtectedRoots(parent.checkout.topLevel),
		...overrides,
	};
}

/** `git worktree list --porcelain` records of the repository, one string per worktree. */
function worktreeRecords(repo: string): string[] {
	return gitOut(repo, ["worktree", "list", "--porcelain"])
		.split("\n\n")
		.filter((record) => record.trim() !== "");
}

function branchExists(repo: string, branch: string): boolean {
	return gitOut(repo, ["branch", "--list", branch]).trim() !== "";
}

/** An executable post-checkout hook, which `git worktree add` runs in the new checkout with the user's configuration. */
function installPostCheckoutHook(parent: Parent, body: string): void {
	const hooks = join(parent.outer, "hooks");
	mkdirSync(hooks, { recursive: true });
	writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	gitOut(parent.repo, ["config", "core.hooksPath", hooks]);
}

/** Nothing of the child is left: no folder, no registration, no branch, no record; the caller's claim stays. */
function assertNothingCreated(parent: Parent): void {
	assert.ok(!existsSync(parent.expectedFolder), `the folder ${parent.expectedFolder} must not exist`);
	assert.equal(worktreeRecords(parent.repo).length, 1, "only the parent checkout stays registered");
	assert.ok(!branchExists(parent.repo, BRANCH), `the branch ${BRANCH} must not exist`);
	const folder = recordsFolder(parent.checkout.commonDir, CHILD_ID);
	assert.ok(!existsSync(join(folder, "record.json")), "no record.json stays");
}

void describe("child worktree creation", () => {
	isolateGitForSuite();

	void it("creates a locked worktree on the child branch at the snapshot, writes the record, and copies the includes", async () => {
		const parent = await startParent(
			{ ".gitignore": ".env\n", ".worktreeinclude": ".env\n", "src/app.ts": "one\n" },
			(repo) => {
				write(repo, "src/app.ts", "uncommitted edit\n");
				write(repo, ".env", "TOKEN=1\n");
			},
			"src",
		);

		const input = await createInput(parent);
		const claim = await acquireClaim(recordsFolder(parent.checkout.commonDir, CHILD_ID), liveClaimant());

		const created = await createChildWorktree(input);

		assert.equal(created.worktreePath, parent.expectedFolder);
		assert.equal(created.branch, BRANCH);
		assert.equal(created.recordsFolder, recordsFolder(parent.checkout.commonDir, CHILD_ID));
		assert.deepEqual(created.copiedIncludes, [".env"]);
		assert.equal(readFileSync(join(created.worktreePath, ".env"), "utf8"), "TOKEN=1\n");
		assert.equal(
			readFileSync(join(created.worktreePath, "src", "app.ts"), "utf8"),
			"uncommitted edit\n",
			"the worktree holds the launch snapshot, uncommitted edit included",
		);
		assert.equal(gitLine(created.worktreePath, ["symbolic-ref", "HEAD"]), `refs/heads/${BRANCH}`);
		assert.equal(gitLine(parent.repo, ["rev-parse", BRANCH]), input.snapshotCommit);
		assert.equal(gitLine(created.worktreePath, ["rev-parse", "HEAD"]), input.snapshotCommit);

		const registration = worktreeRecords(parent.repo).find((record) =>
			record.startsWith(`worktree ${created.worktreePath}\n`),
		);

		assert.ok(registration, `the worktree is registered: ${worktreeRecords(parent.repo).join(" | ")}`);
		assert.ok(registration.split("\n").includes("locked pi-subagents"), `locked with the reason: ${registration}`);

		const expectedRecord = {
			...input.record,
			branch: BRANCH,
			snapshotCommit: input.snapshotCommit,
			lastCaptureCommit: null,
			worktreePath: parent.expectedFolder,
			state: "launching",
		};

		assert.deepEqual(created.record, expectedRecord);
		assert.deepEqual(await readRecord(created.recordsFolder), expectedRecord, "record.json is on disk before return");
		assert.equal(readdirSync(created.recordsFolder).includes("claim"), true, "the caller's claim is untouched");
		await claim.release();
	});

	void it("rolls everything back when a copied link resolves into a protected root", async () => {
		const parent = await startParent(
			{ ".gitignore": "links/\n", ".worktreeinclude": "links/\n", "a.txt": "a\n" },
			(repo) => {
				mkdirSync(join(repo, "links"));
				symlinkSync(join(repo, "a.txt"), join(repo, "links", "escape"));
			},
		);

		const claim = await acquireClaim(recordsFolder(parent.checkout.commonDir, CHILD_ID), liveClaimant());

		await assert.rejects(createChildWorktree(await createInput(parent)), (error: Error) =>
			assertChildWorktreeError(error, "include-link-escapes", join(parent.expectedFolder, "links", "escape")),
		);

		assertNothingCreated(parent);
		assert.ok(existsSync(join(claim.folder, "claim", "owner.json")), "the caller's claim stays held");
		await claim.release();
	});

	void it("fails before touching an existing target folder", async () => {
		const parent = await startParent({ "a.txt": "a\n" });
		write(parent.expectedFolder, "keep.txt", "someone else's file\n");

		await assert.rejects(createChildWorktree(await createInput(parent)), (error: Error) =>
			assertChildWorktreeError(error, "worktree-folder-exists", parent.expectedFolder),
		);

		assert.deepEqual(readdirSync(parent.expectedFolder), ["keep.txt"]);
		assert.equal(readFileSync(join(parent.expectedFolder, "keep.txt"), "utf8"), "someone else's file\n");
		assert.equal(worktreeRecords(parent.repo).length, 1);
		assert.ok(!branchExists(parent.repo, BRANCH));
		assert.ok(!existsSync(join(recordsFolder(parent.checkout.commonDir, CHILD_ID), "record.json")));
	});

	void it("fails without deleting a child branch that already exists", async () => {
		const parent = await startParent({ "a.txt": "a\n" });
		gitOut(parent.repo, ["branch", BRANCH]);
		const tip = gitLine(parent.repo, ["rev-parse", BRANCH]);

		await assert.rejects(createChildWorktree(await createInput(parent)), (error: Error) =>
			assertChildWorktreeError(error, "child-branch-exists", BRANCH),
		);

		assert.equal(gitLine(parent.repo, ["rev-parse", BRANCH]), tip, "the existing branch keeps its commit");
		assert.ok(!existsSync(parent.expectedFolder));
		assert.equal(worktreeRecords(parent.repo).length, 1);
	});

	void it("fails when the worktree root lies inside the checkout", async () => {
		const parent = await startParent({ "a.txt": "a\n" });
		const root = join(parent.repo, "worktrees");

		await assert.rejects(createChildWorktree(await createInput(parent, { root })), (error: Error) =>
			assertChildWorktreeError(error, "root-inside-checkout", root),
		);

		assert.ok(!existsSync(root), "nothing is created inside the checkout");
		assert.equal(worktreeRecords(parent.repo).length, 1);
		assert.ok(!branchExists(parent.repo, BRANCH));
	});

	void it("removes a checkout that git worktree add created before a post-checkout hook failed", async () => {
		const parent = await startParent({ "a.txt": "a\n" });
		installPostCheckoutHook(parent, "exit 19");

		await assert.rejects(createChildWorktree(await createInput(parent)), /exit 19/);

		assertNothingCreated(parent);
	});

	void it("keeps and records a checkout whose failing hook left files that block its removal", async () => {
		const parent = await startParent({ "a.txt": "a\n" });
		installPostCheckoutHook(parent, "echo stray > stray.txt\nexit 19");
		const input = await createInput(parent);

		await assert.rejects(createChildWorktree(input), (error: Error) =>
			assertChildWorktreeError(error, "rollback-incomplete", parent.expectedFolder),
		);

		assert.ok(existsSync(join(parent.expectedFolder, "stray.txt")), "the folder and its files stay");
		const registration = worktreeRecords(parent.repo).find((record) => record.includes(parent.expectedFolder));
		assert.ok(registration?.split("\n").includes("locked pi-subagents"), `it stays locked: ${registration}`);
		assert.ok(branchExists(parent.repo, BRANCH), "the branch stays with its checkout");
		const record = await readRecord(recordsFolder(parent.checkout.commonDir, CHILD_ID));
		assert.equal(record.worktreePath, parent.expectedFolder, "an ownership record lets the sweep find it");
		assert.equal(record.state, "launching");
	});

	void it("leaves another tool's stale worktree registration alone when it discards", async () => {
		const parent = await startParent({ "a.txt": "a\n" });
		const foreign = join(parent.outer, "foreign-worktree");
		gitOut(parent.repo, ["worktree", "add", "--quiet", "-b", "foreign", foreign]);
		rmSync(foreign, { recursive: true });
		const created = await createChildWorktree(await createInput(parent));

		await discardCreatedWorktree(created);

		assert.ok(
			worktreeRecords(parent.repo).some((record) => record.startsWith(`worktree ${foreign}\n`)),
			"the missing foreign checkout keeps its registration",
		);
	});

	void it("discards a created worktree that no child ran in", async () => {
		const parent = await startParent({ ".gitignore": ".env\n", ".worktreeinclude": ".env\n", "a.txt": "a\n" }, (repo) =>
			write(repo, ".env", "TOKEN=1\n"),
		);

		const created = await createChildWorktree(await createInput(parent));

		await discardCreatedWorktree(created);

		assertNothingCreated(parent);
	});
});
