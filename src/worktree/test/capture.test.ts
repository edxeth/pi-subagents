import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "node:test";
import { captureWorktree, type CaptureInput, type CaptureOutcome } from "../capture.ts";
import { childBranchName, rescueBranchName } from "../paths.ts";
import {
	createCommittedRepository,
	gitLine,
	gitOut,
	isolateGitForSuite,
} from "../../../test/support/git-repository.ts";
import { assert, createTestDir, join } from "../../../test/support/index.ts";

const AGENT = "worker";

const CHILD_ID = "abcdef012345";

const BRANCH = childBranchName(AGENT, CHILD_ID);

const ALLOW_FILE_PROTOCOL = ["-c", "protocol.file.allow=always"] as const;

interface Child {
	outer: string;
	parent: string;
	worktree: string;
	launch: string;
}

function startChild(
	files: Readonly<Record<string, string>>,
	prepare: (parent: string, outer: string) => void = () => {},
) {
	const outer = realpathSync(createTestDir());
	const parent = createCommittedRepository(join(outer, "repo"), files);
	prepare(parent, outer);
	const launch = gitLine(parent, ["rev-parse", "HEAD"]);
	const worktree = join(outer, "worktrees", "repo-0123456789ab", CHILD_ID);
	gitOut(parent, ["worktree", "add", "--quiet", "--lock", "--reason", "pi-subagents", "-b", BRANCH, worktree, launch]);

	return { outer, parent, worktree, launch };
}

function commitGitlink(parent: string, path: string) {
	const target = gitLine(parent, ["rev-parse", "HEAD"]);
	gitOut(parent, ["update-index", "--add", "--cacheinfo", `160000,${target},${path}`]);
	gitOut(parent, ["commit", "--quiet", "--no-gpg-sign", "-m", "add gitlink"]);
}

function write(root: string, relativePath: string, content: string) {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

function captureInput(child: Child) {
	return {
		worktreePath: child.worktree,
		branch: BRANCH,
		agent: AGENT,
		childId: CHILD_ID,
		commonDir: join(child.parent, ".git"),
	};
}

function repositoryState(repo: string, indexFiles: readonly string[], files: readonly string[]) {
	return {
		refs: gitOut(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]),
		worktrees: gitOut(repo, ["worktree", "list", "--porcelain"]),
		indexes: indexFiles.map((file) => readFileSync(file).toString("base64")),
		files: files.map((file) => readFileSync(file, "utf8")),
	};
}

function indexFileOf(checkout: string) {
	return join(gitLine(checkout, ["rev-parse", "--absolute-git-dir"]), "index");
}

function assertRefused(outcome: CaptureOutcome, names: string) {
	assert.equal(outcome.kind, "kept", JSON.stringify(outcome));
	assert.ok(outcome.kind === "kept");
	assert.equal(outcome.captureCommit, null, "nothing was captured");
	assert.equal(outcome.changed, false);
	assert.ok(outcome.reason.includes(names), `expected the reason to name ${names}: ${outcome.reason}`);
}

function branchTip(repo: string, branch: string) {
	return gitLine(repo, ["rev-parse", "--verify", `refs/heads/${branch}`]);
}

function treePaths(repo: string, commit: string) {
	return gitOut(repo, ["ls-tree", "-r", "--name-only", commit]).trim().split("\n").toSorted();
}

function blob(repo: string, commit: string, path: string) {
	return gitOut(repo, ["show", `${commit}:${path}`]);
}

function commitSubject(repo: string, commit: string) {
	return gitLine(repo, ["log", "-1", "--format=%s", commit]);
}

function unreferencedChildCommits(repo: string, parent: string) {
	const reachable = new Set(gitOut(repo, ["rev-list", "--all"]).trim().split("\n"));

	return gitOut(repo, ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"])
		.trim()
		.split("\n")
		.filter((line) => line.startsWith("commit "))
		.map((line) => line.slice("commit ".length))
		.filter((commit) => !reachable.has(commit) && gitLine(repo, ["log", "-1", "--format=%P", commit]) === parent)
		.map((commit) => commitSubject(repo, commit))
		.toSorted();
}

function runInFirstIndexChangeAfterBranchMoved(child: Child, body: string) {
	const hooks = join(child.outer, "hooks");
	const ran = join(child.outer, "index-update-seen");
	mkdirSync(hooks);
	writeFileSync(
		join(hooks, "post-index-change"),
		`#!/bin/sh
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE
[ -e '${ran}' ] && exit 0
[ "$(git -C '${child.parent}' rev-parse 'refs/heads/${BRANCH}')" = '${child.launch}' ] && exit 0
: > '${ran}'
cd '${child.worktree}' || exit 1
${body}
`,
		{ mode: 0o755 },
	);
	gitOut(child.parent, ["config", "core.hooksPath", hooks]);

	return ran;
}

function registration(parent: string, worktree: string) {
	const records = gitOut(parent, ["worktree", "list", "--porcelain"]).split("\n\n");
	const record = records.find((entry) => entry.startsWith(`worktree ${worktree}\n`));

	return {
		registered: record !== undefined,
		locked: record?.split("\n").some((line) => line.startsWith("locked")) ?? false,
	};
}

function assertFolderKept(outcome: CaptureOutcome, child: Child, reasonNames: string) {
	assert.equal(outcome.kind, "kept", JSON.stringify(outcome));
	assert.ok(outcome.kind === "kept");
	assert.ok(outcome.reason.includes(reasonNames), `expected the reason to name ${reasonNames}: ${outcome.reason}`);
	assert.ok(existsSync(child.worktree), "the folder stays");
	assert.deepEqual(
		registration(child.parent, child.worktree),
		{ registered: true, locked: true },
		"still registered and locked",
	);

	return outcome.captureCommit;
}

function assertKept(outcome: CaptureOutcome, child: Child, reasonNames: string) {
	const captureCommit = assertFolderKept(outcome, child, reasonNames);

	assert.ok(captureCommit !== null, "the child branch holds a capture");

	return captureCommit;
}

void describe("worktree capture and removal", () => {
	isolateGitForSuite();

	void it("captures edited tracked, flagged, and untracked files, advances the branch, and removes the folder", async () => {
		const child = startChild(
			{
				".gitignore": "*.log\n",
				"tracked.txt": "one\n",
				"flag-edit.txt": "flag\n",
				"skip-gone.txt": "skip\n",
				"same.txt": "same\n",
			},
			(parent) => commitGitlink(parent, "vendor/lib"),
		);

		const { worktree } = child;
		writeFileSync(join(worktree, "tracked.txt"), "one edited\n");
		gitOut(worktree, ["update-index", "--assume-unchanged", "flag-edit.txt"]);
		writeFileSync(join(worktree, "flag-edit.txt"), "flag edited\n");
		gitOut(worktree, ["update-index", "--skip-worktree", "skip-gone.txt"]);
		rmSync(join(worktree, "skip-gone.txt"));
		write(worktree, "new/untracked.txt", "fresh\n");
		writeFileSync(join(worktree, "debug.log"), "ignored, disposable\n");
		assert.equal(
			gitOut(worktree, ["status", "--porcelain", "--untracked-files=all"]),
			" M tracked.txt\n?? new/untracked.txt\n",
		);

		const outcome = await captureWorktree(captureInput(child));

		assert.equal(outcome.kind, "removed", JSON.stringify(outcome));
		assert.ok(outcome.kind === "removed");
		assert.equal(outcome.changed, true);
		const capture = outcome.captureCommit;
		assert.equal(
			gitLine(child.parent, ["rev-parse", `${capture}^`]),
			child.launch,
			"the capture's parent is the expected tip",
		);
		assert.equal(branchTip(child.parent, BRANCH), capture, "the child branch moved to the capture");
		assert.equal(commitSubject(child.parent, capture), "pi-subagents capture", "the capture commit names its step");
		assert.deepEqual(treePaths(child.parent, capture), [
			".gitignore",
			"flag-edit.txt",
			"new/untracked.txt",
			"same.txt",
			"tracked.txt",
			"vendor/lib",
		]);
		assert.equal(blob(child.parent, capture, "tracked.txt"), "one edited\n");
		assert.equal(blob(child.parent, capture, "flag-edit.txt"), "flag edited\n");
		assert.equal(blob(child.parent, capture, "new/untracked.txt"), "fresh\n");
		assert.match(gitOut(child.parent, ["ls-tree", capture, "vendor/lib"]), /^160000 commit /, "the gitlink is kept");
		assert.ok(!existsSync(worktree), "the folder is removed");
		assert.deepEqual(registration(child.parent, worktree), { registered: false, locked: false });
	});

	void it("removes an unchanged child without moving its branch", async () => {
		const child = startChild({ "a.txt": "a\n" });

		const outcome = await captureWorktree(captureInput(child));

		assert.deepEqual(outcome, { kind: "removed", captureCommit: child.launch, changed: false });
		assert.equal(branchTip(child.parent, BRANCH), child.launch);
		assert.ok(!existsSync(child.worktree));
	});

	void it("does not move a child branch that moved while its capture was taken, and keeps the folder", async () => {
		const child = startChild({ "a.txt": "a\n", "b.txt": "b\n" });
		writeFileSync(join(child.worktree, "b.txt"), "left uncommitted\n");
		const movedTo = gitLine(child.parent, ["commit-tree", `${child.launch}^{tree}`, "-p", child.launch, "-m", "moved"]);
		const hooks = join(child.outer, "hooks");
		mkdirSync(hooks);
		writeFileSync(
			join(hooks, "post-index-change"),
			`#!/bin/sh
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE
git -C '${child.parent}' update-ref 'refs/heads/${BRANCH}' ${movedTo}
`,
			{ mode: 0o755 },
		);
		gitOut(child.parent, ["config", "core.hooksPath", hooks]);

		const outcome = await captureWorktree(captureInput(child));

		const captureCommit = assertFolderKept(outcome, child, `not at the expected commit ${child.launch}`);
		assert.equal(captureCommit, null, "the child branch did not get the capture");
		assert.equal(branchTip(child.parent, BRANCH), movedTo, "the branch is not moved again");
		assert.equal(readFileSync(join(child.worktree, "b.txt"), "utf8"), "left uncommitted\n");
	});

	void it("keeps the folder when files were written inside a gitlink folder", async () => {
		const child = startChild({ "a.txt": "a\n" }, (parent) => commitGitlink(parent, "vendor/lib"));
		write(child.worktree, "vendor/lib/notes.txt", "invisible to status\n");

		const outcome = await captureWorktree(captureInput(child));

		assertKept(outcome, child, "vendor/lib");
		assert.ok(existsSync(join(child.worktree, "vendor/lib/notes.txt")));
	});

	void it("keeps the folder when the child created a nested repository", async () => {
		const child = startChild({ "a.txt": "a\n" });
		const nested = join(child.worktree, "nest");
		mkdirSync(nested);
		gitOut(nested, ["init", "--quiet", "--initial-branch=main"]);
		writeFileSync(join(nested, "n.txt"), "nested\n");
		gitOut(nested, ["add", "-A"]);
		gitOut(nested, ["commit", "--quiet", "--no-gpg-sign", "-m", "nested"]);

		const outcome = await captureWorktree(captureInput(child));

		assertKept(outcome, child, "nest");
		assert.ok(existsSync(join(nested, "n.txt")));
	});

	void it("keeps the folder when the child created a nested repository without commits", async () => {
		const child = startChild({ "a.txt": "a\n" });
		const nested = join(child.worktree, "nest");
		mkdirSync(nested);
		gitOut(nested, ["init", "--quiet", "--initial-branch=main"]);
		writeFileSync(join(nested, "n.txt"), "nested\n");

		const outcome = await captureWorktree(captureInput(child));

		assertKept(outcome, child, "nest");
		assert.ok(existsSync(join(nested, "n.txt")));
	});

	void it("keeps the folder when a repository sits inside an ignored folder", async () => {
		const child = startChild({ ".gitignore": "scratch/\n", "a.txt": "a\n" });
		const nested = join(child.worktree, "scratch", "tool");
		mkdirSync(nested, { recursive: true });
		gitOut(nested, ["init", "--quiet", "--initial-branch=main"]);
		writeFileSync(join(nested, "work.txt"), "never committed anywhere\n");

		const outcome = await captureWorktree(captureInput(child));

		assertKept(outcome, child, join("scratch", "tool", ".git"));
		assert.ok(existsSync(join(nested, "work.txt")));
	});

	void it("keeps the folder when an initialized submodule is dirty", async () => {
		const child = startChild({ "a.txt": "a\n" }, (parent, outer) => {
			const library = createCommittedRepository(join(outer, "library"), { "lib.txt": "lib\n" });
			gitOut(parent, [...ALLOW_FILE_PROTOCOL, "submodule", "--quiet", "add", library, "sub"]);
			gitOut(parent, ["commit", "--quiet", "--no-gpg-sign", "-m", "add submodule"]);
		});

		gitOut(child.worktree, [...ALLOW_FILE_PROTOCOL, "submodule", "--quiet", "update", "--init"]);
		writeFileSync(join(child.worktree, "sub", "lib.txt"), "edited inside the submodule\n");

		const outcome = await captureWorktree(captureInput(child));

		assertKept(outcome, child, "sub");
		assert.equal(readFileSync(join(child.worktree, "sub", "lib.txt"), "utf8"), "edited inside the submodule\n");
	});

	void it("keeps a child that enabled sparse checkout without a capture, and leaves branch, files, index, and lock alone", async () => {
		const child = startChild({ "a.txt": "a\n", "sub/b.txt": "b\n", "other/c.txt": "c\n" });
		gitOut(child.worktree, ["sparse-checkout", "set", "--cone", "sub"]);
		writeFileSync(join(child.worktree, "sub", "b.txt"), "edited\n");
		const index = join(gitLine(child.worktree, ["rev-parse", "--absolute-git-dir"]), "index");
		const indexBefore = readFileSync(index);

		const outcome = await captureWorktree(captureInput(child));

		// WARNING: no Git command may run between the capture and this read: `git status` would refresh the index.
		assert.ok(readFileSync(index).equals(indexBefore), "the child's index is byte-identical");
		assert.equal(outcome.kind, "kept", JSON.stringify(outcome));
		assert.ok(outcome.kind === "kept");
		assert.equal(outcome.captureCommit, null, "no capture exists");
		assert.equal(outcome.changed, false);
		assert.match(outcome.reason, /sparse checkout/);
		assert.ok(outcome.reason.includes(child.worktree), outcome.reason);
		assert.equal(branchTip(child.parent, BRANCH), child.launch, "the branch is not moved");
		assert.equal(readFileSync(join(child.worktree, "sub", "b.txt"), "utf8"), "edited\n");
		assert.ok(!existsSync(join(child.worktree, "other")), "sparse checkout still leaves other/ out");
		assert.deepEqual(registration(child.parent, child.worktree), { registered: true, locked: true });
		assert.deepEqual(
			gitOut(child.parent, ["for-each-ref", "--format=%(refname)", "refs/heads/pi-subagents/"]).trim().split("\n"),
			[`refs/heads/${BRANCH}`],
			"no rescue branch either",
		);
	});

	void it("keeps the folder, re-locked, when Git refuses the removal, and removes it once the cause is gone", async () => {
		const child = startChild({ "a.txt": "a\n" });
		writeFileSync(join(child.worktree, "a.txt"), "edited\n");
		const modules = join(gitLine(child.worktree, ["rev-parse", "--absolute-git-dir"]), "modules");
		mkdirSync(modules);

		const refused = await captureWorktree(captureInput(child));

		const capture = assertKept(refused, child, "git worktree remove");
		assert.ok(refused.kind === "kept" && refused.reason.includes(child.worktree), JSON.stringify(refused));
		assert.equal(branchTip(child.parent, BRANCH), capture, "the capture is saved on the branch");
		assert.equal(readFileSync(join(child.worktree, "a.txt"), "utf8"), "edited\n");

		rmdirSync(modules);
		const retried = await captureWorktree(captureInput(child));

		assert.deepEqual(retried, { kind: "removed", captureCommit: capture, changed: false });
		assert.ok(!existsSync(child.worktree));
	});

	void it("keeps a folder Git lost track of during the removal, and names the cause and the sweep", async () => {
		const child = startChild({ "a.txt": "a\n" }, (parent) => {
			writeFileSync(join(parent, ".git", "info", "exclude"), "cache/\n");
		});

		writeFileSync(join(child.worktree, "a.txt"), "edited\n");

		const cache = join(child.worktree, "cache");
		write(child.worktree, "cache/entry", "ignored\n");
		chmodSync(cache, 0o555);

		let outcome: CaptureOutcome;

		try {
			outcome = await captureWorktree(captureInput(child));
		} finally {
			chmodSync(cache, 0o755);
		}

		assert.ok(outcome.kind === "kept", JSON.stringify(outcome));
		assert.match(
			outcome.reason,
			/Git lost track of the worktree .*lsof \+D .*leftover sweep at the next Pi start deletes/,
		);
		assert.ok(readdirSync(child.worktree).includes("cache"), "nothing more is deleted");
		assert.ok(existsSync(child.worktree), "the folder stays");
		assert.equal(
			blob(child.parent, branchTip(child.parent, BRANCH), "a.txt"),
			"edited\n",
			"the capture is on the branch",
		);
		assert.deepEqual(registration(child.parent, child.worktree), { registered: false, locked: false });
	});

	void it("keeps the folder when a fresh snapshot differs from the capture, even where status sees nothing", async () => {
		const child = startChild({ "a.txt": "a\n", "b.txt": "b\n" });
		writeFileSync(join(child.worktree, "b.txt"), "captured\n");

		const statusAfterEdit = join(child.outer, "status-after-edit");

		const edited = runInFirstIndexChangeAfterBranchMoved(
			child,
			`git update-index --assume-unchanged a.txt
printf 'written after the capture\\n' > a.txt
git status --porcelain --untracked-files=all > '${statusAfterEdit}'`,
		);

		const outcome = await captureWorktree(captureInput(child));

		assert.ok(existsSync(edited), "the edit came after the capture's index update");
		assert.equal(readFileSync(statusAfterEdit, "utf8"), "", "status sees nothing");

		const capture = assertKept(outcome, child, "fresh snapshot");
		assert.equal(branchTip(child.parent, BRANCH), capture, "the capture is saved on the branch");
		assert.deepEqual(
			unreferencedChildCommits(child.parent, capture),
			["pi-subagents capture check"],
			"the differing fresh snapshot is a commit on the capture, named for the check and on no branch",
		);
		assert.equal(blob(child.parent, capture, "a.txt"), "a\n", "the capture does not hold the late bytes");
		assert.equal(blob(child.parent, capture, "b.txt"), "captured\n");
		assert.equal(
			readFileSync(join(child.worktree, "a.txt"), "utf8"),
			"written after the capture\n",
			"the late bytes stay",
		);
	});

	void it("reports a failure after the branch moved as kept, with the capture, and leaves the folder locked", async () => {
		const child = startChild({ "a.txt": "a\n" });
		writeFileSync(join(child.worktree, "a.txt"), "edited\n");
		const indexLock = join(gitLine(child.worktree, ["rev-parse", "--absolute-git-dir"]), "index.lock");
		writeFileSync(indexLock, "");

		const outcome = await captureWorktree(captureInput(child));

		const capture = assertKept(outcome, child, "index.lock");
		assert.ok(outcome.kind === "kept" && outcome.changed, JSON.stringify(outcome));
		assert.equal(branchTip(child.parent, BRANCH), capture, "the caller learns where the branch now is");
		assert.equal(readFileSync(join(child.worktree, "a.txt"), "utf8"), "edited\n");
	});

	void it("stores the capture of a child that switched to its own branch at a rescue branch and keeps the folder", async () => {
		const child = startChild({ "a.txt": "a\n", "b.txt": "b\n" });
		gitOut(child.worktree, ["switch", "--quiet", "-c", "user-branch"]);
		writeFileSync(join(child.worktree, "a.txt"), "committed on the user branch\n");
		gitOut(child.worktree, ["commit", "--quiet", "--no-gpg-sign", "-am", "user work"]);
		const userTip = branchTip(child.parent, "user-branch");
		writeFileSync(join(child.worktree, "b.txt"), "uncommitted on the user branch\n");

		const outcome = await captureWorktree(captureInput(child));

		assert.equal(outcome.kind, "rescued", JSON.stringify(outcome));
		assert.ok(outcome.kind === "rescued");
		assert.equal(outcome.rescueBranch, rescueBranchName(BRANCH, 1));
		assert.ok(outcome.reason.includes("user-branch"), outcome.reason);
		assert.equal(branchTip(child.parent, outcome.rescueBranch), outcome.rescueCommit);
		assert.equal(gitLine(child.parent, ["rev-parse", `${outcome.rescueCommit}^`]), userTip);
		assert.equal(blob(child.parent, outcome.rescueCommit, "b.txt"), "uncommitted on the user branch\n");
		assert.equal(branchTip(child.parent, "user-branch"), userTip, "the user branch is unchanged");
		assert.equal(branchTip(child.parent, BRANCH), child.launch, "the child branch is unchanged");
		assert.ok(existsSync(child.worktree));
		assert.deepEqual(registration(child.parent, child.worktree), { registered: true, locked: true });
	});

	void it("takes the first free rescue branch for a detached child", async () => {
		const child = startChild({ "a.txt": "a\n" });
		const taken = rescueBranchName(BRANCH, 1);
		gitOut(child.parent, ["branch", taken, child.launch]);
		gitOut(child.worktree, ["switch", "--quiet", "--detach"]);
		writeFileSync(join(child.worktree, "a.txt"), "edited while detached\n");

		const outcome = await captureWorktree(captureInput(child));

		assert.equal(outcome.kind, "rescued", JSON.stringify(outcome));
		assert.ok(outcome.kind === "rescued");
		assert.equal(outcome.rescueBranch, rescueBranchName(BRANCH, 2));
		assert.match(outcome.reason, /detached/);
		assert.equal(blob(child.parent, outcome.rescueCommit, "a.txt"), "edited while detached\n");
		assert.equal(branchTip(child.parent, taken), child.launch, "the taken rescue branch is unchanged");
		assert.equal(branchTip(child.parent, BRANCH), child.launch);
		assert.ok(existsSync(child.worktree));
	});

	void it("refuses the main checkout, even on a branch named like the child branch, and changes no ref, index, or file", async () => {
		const outer = realpathSync(createTestDir());
		const parent = createCommittedRepository(join(outer, "repo"), { "a.txt": "a\n" });
		gitOut(parent, ["switch", "--quiet", "-c", BRANCH]);
		writeFileSync(join(parent, "a.txt"), "staged-only\n");
		gitOut(parent, ["add", "a.txt"]);
		writeFileSync(join(parent, "a.txt"), "working-copy\n");

		const state = () => repositoryState(parent, [join(parent, ".git", "index")], [join(parent, "a.txt")]);

		const before = state();

		const outcome = await captureWorktree({
			worktreePath: parent,
			branch: BRANCH,
			agent: AGENT,
			childId: CHILD_ID,
			commonDir: join(parent, ".git"),
		});

		assertRefused(outcome, "main checkout");
		assert.deepEqual(state(), before);
	});

	void it("refuses a subdirectory of the child worktree, a link to it, a missing folder, and another branch", async () => {
		const child = startChild({ "a.txt": "a\n", "sub/b.txt": "b\n" });
		writeFileSync(join(child.worktree, "a.txt"), "edited\n");
		const link = join(child.outer, "link-to-child");
		symlinkSync(child.worktree, link);

		const state = () =>
			repositoryState(
				child.parent,
				[indexFileOf(child.parent), indexFileOf(child.worktree)],
				[join(child.worktree, "a.txt"), join(child.worktree, "sub", "b.txt")],
			);

		const before = state();

		const cases: Array<{ input: CaptureInput; names: string }> = [
			{ input: { ...captureInput(child), worktreePath: join(child.worktree, "sub") }, names: "not the top level" },
			{ input: { ...captureInput(child), worktreePath: link }, names: "symbolic link" },
			...[`${link}/`, `${link}/.`, `${link}//`, `${child.outer}/x/../link-to-child`, "link-to-child"].map(
				(worktreePath) => ({
					input: { ...captureInput(child), worktreePath },
					names: "not a normalized absolute path",
				}),
			),
			{ input: { ...captureInput(child), worktreePath: join(child.outer, "missing") }, names: "does not exist" },
			{ input: { ...captureInput(child), branch: "main" }, names: `child branch ${BRANCH}` },
		];

		for (const { input, names } of cases) {
			// oxlint-disable-next-line no-await-in-loop -- Each target is one independent case.
			assertRefused(await captureWorktree(input), names);
			assert.deepEqual(state(), before, names);
		}
	});

	void it("with no child branch, refuses an on-branch capture and still rescues a child that left the branch", async () => {
		const child = startChild({ "a.txt": "a\n" });
		writeFileSync(join(child.worktree, "a.txt"), "edited\n");

		const state = () => repositoryState(child.parent, [indexFileOf(child.worktree)], [join(child.worktree, "a.txt")]);

		gitOut(child.parent, ["update-ref", "-d", `refs/heads/${BRANCH}`]);
		const before = state();

		assertRefused(await captureWorktree(captureInput(child)), "does not exist");
		assert.deepEqual(state(), before);

		gitOut(child.parent, ["update-ref", `refs/heads/${BRANCH}`, child.launch]);
		gitOut(child.worktree, ["switch", "--quiet", "--detach"]);
		gitOut(child.parent, ["branch", "-D", BRANCH]);

		const outcome = await captureWorktree(captureInput(child));

		assert.equal(outcome.kind, "rescued", JSON.stringify(outcome));
		assert.ok(outcome.kind === "rescued");
		assert.equal(blob(child.parent, outcome.rescueCommit, "a.txt"), "edited\n");
		assert.equal(gitOut(child.parent, ["branch", "--list", BRANCH]), "", "the child branch is not recreated");
		assert.ok(existsSync(child.worktree));
	});

	void it("refuses a worktree of another repository than the records folder's", async () => {
		const child = startChild({ "a.txt": "a\n" });
		writeFileSync(join(child.worktree, "a.txt"), "edited\n");
		const other = createCommittedRepository(join(child.outer, "other"), { "o.txt": "o\n" });

		const state = () => [
			repositoryState(child.parent, [indexFileOf(child.worktree)], [join(child.worktree, "a.txt")]),
			repositoryState(other, [indexFileOf(other)], []),
		];

		const before = state();

		const outcome = await captureWorktree({ ...captureInput(child), commonDir: join(other, ".git") });

		assertRefused(outcome, "another repository");
		assert.deepEqual(state(), before);
	});
});
