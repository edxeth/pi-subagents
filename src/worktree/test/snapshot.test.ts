import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { ChildWorktreeError } from "../errors.ts";
import { describeCheckout } from "../paths.ts";
import { resolveHead, snapshotCheckout } from "../snapshot.ts";
import {
	createCommittedRepository,
	gitLine,
	gitOut,
	isolateGitForSuite,
} from "../../../test/support/git-repository.ts";
import { assert, createTestDir, join } from "../../../test/support/index.ts";

const FIXED_IDENTITY = "pi-subagents <pi-subagents@localhost>";

const LAUNCH_SNAPSHOT = { message: "pi-subagents launch snapshot" } as const;

function treePaths(repo: string, commit: string) {
	return gitOut(repo, ["ls-tree", "-r", "--name-only", commit]).trim().split("\n").toSorted();
}

function blob(repo: string, commit: string, path: string) {
	return gitOut(repo, ["show", `${commit}:${path}`]);
}

function treeEntry(repo: string, commit: string, path: string) {
	return gitLine(repo, ["ls-tree", commit, "--", path]);
}

function initRepositoryWithoutCommits(folder: string) {
	mkdirSync(folder, { recursive: true });
	gitOut(folder, ["init", "--quiet"]);
}

void describe("launch snapshot", () => {
	isolateGitForSuite();

	void it("records staged, unstaged, untracked, and flagged files, skips ignored files, and leaves the parent untouched", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"), {
			".gitignore": "ignored/\n*.log\n",
			"tracked.txt": "one\n",
			"staged.txt": "old\n",
			"removed.txt": "to be removed\n",
			"deleted.txt": "to be deleted\n",
			"src/lib.ts": "export const x = 1;\n",
			"flag-edit.txt": "flag\n",
			"flag-gone.txt": "gone\n",
			"skip-edit.txt": "skip\n",
			"skip-gone.txt": "skip gone\n",
		});

		writeFileSync(join(repo, "tracked.txt"), "one edited\n");
		writeFileSync(join(repo, "staged.txt"), "new\n");
		gitOut(repo, ["add", "staged.txt"]);
		gitOut(repo, ["rm", "--quiet", "removed.txt"]);
		rmSync(join(repo, "deleted.txt"));
		writeFileSync(join(repo, "untracked.txt"), "fresh\n");
		mkdirSync(join(repo, "src", "new"));
		writeFileSync(join(repo, "src", "new", "deep.ts"), "export const y = 2;\n");
		mkdirSync(join(repo, "ignored"));
		writeFileSync(join(repo, "ignored", "x.txt"), "never\n");
		writeFileSync(join(repo, "debug.log"), "never\n");
		gitOut(repo, ["update-index", "--assume-unchanged", "flag-edit.txt", "flag-gone.txt"]);
		gitOut(repo, ["update-index", "--skip-worktree", "skip-edit.txt", "skip-gone.txt"]);
		writeFileSync(join(repo, "flag-edit.txt"), "flag edited\n");
		rmSync(join(repo, "flag-gone.txt"));
		writeFileSync(join(repo, "skip-edit.txt"), "skip edited\n");
		rmSync(join(repo, "skip-gone.txt"));
		const indexBefore = readFileSync(join(repo, ".git", "index"));
		const head = gitLine(repo, ["rev-parse", "HEAD"]);

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		// WARNING: no Git command may run between the snapshot and this read: `git status` would refresh the index.
		assert.ok(readFileSync(join(repo, ".git", "index")).equals(indexBefore), "the parent's index is byte-identical");
		assert.equal(snapshot.head, head);
		assert.notEqual(snapshot.commit, head);
		assert.equal(gitLine(repo, ["rev-parse", `${snapshot.commit}^`]), head, "the snapshot's parent is HEAD");
		assert.equal(gitLine(repo, ["rev-parse", `${snapshot.commit}^{tree}`]), snapshot.tree);
		assert.deepEqual(treePaths(repo, snapshot.commit), [
			".gitignore",
			"flag-edit.txt",
			"skip-edit.txt",
			"src/lib.ts",
			"src/new/deep.ts",
			"staged.txt",
			"tracked.txt",
			"untracked.txt",
		]);
		assert.equal(blob(repo, snapshot.commit, "tracked.txt"), "one edited\n");
		assert.equal(blob(repo, snapshot.commit, "staged.txt"), "new\n");
		assert.equal(blob(repo, snapshot.commit, "flag-edit.txt"), "flag edited\n");
		assert.equal(blob(repo, snapshot.commit, "skip-edit.txt"), "skip edited\n");
		assert.equal(blob(repo, snapshot.commit, "untracked.txt"), "fresh\n");
		assert.equal(gitLine(repo, ["log", "-1", "--format=%an <%ae>", snapshot.commit]), FIXED_IDENTITY);
		assert.equal(
			gitLine(repo, ["log", "-1", "--format=%B", snapshot.commit]),
			"pi-subagents launch snapshot",
			"the commit message is the caller's message and nothing else",
		);
		assert.equal(gitLine(repo, ["rev-parse", "HEAD"]), head, "HEAD did not move");
		assert.equal(gitLine(repo, ["rev-parse", "main"]), head, "the branch did not move");

		assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "one edited\n");
		assert.equal(readFileSync(join(repo, "flag-edit.txt"), "utf8"), "flag edited\n");
		assert.ok(!existsSync(join(repo, "flag-gone.txt")));
		assert.ok(!existsSync(join(repo, "skip-gone.txt")));
		assert.ok(existsSync(join(repo, "ignored", "x.txt")));
		const tags = gitOut(repo, ["ls-files", "-v"]);
		assert.match(tags, /^h flag-edit\.txt$/m, "assume-unchanged flag kept");
		assert.match(tags, /^h flag-gone\.txt$/m);
		assert.match(tags, /^S skip-edit\.txt$/m, "skip-worktree flag kept");
		assert.match(tags, /^S skip-gone\.txt$/m);
		assert.doesNotMatch(tags, /removed\.txt/, "the staged removal stands");
		assert.match(tags, /^H deleted\.txt$/m, "the unstaged deletion is still only on disk");
		assert.deepEqual(snapshot.unsavedFolders, [], "no nested repository, nothing listed");
	});

	void it("leaves out an untracked nested repository without commits, saves the rest, and lists it", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"), {
			"tracked.txt": "one\n",
			"deleted.txt": "to be deleted\n",
		});

		writeFileSync(join(repo, "tracked.txt"), "one edited\n");
		rmSync(join(repo, "deleted.txt"));
		writeFileSync(join(repo, "untracked.txt"), "fresh\n");
		writeFileSync(join(repo, "sub-notes.txt"), "kept\n");
		initRepositoryWithoutCommits(join(repo, "sub"));
		writeFileSync(join(repo, "sub", "inside.txt"), "never saved\n");
		const head = gitLine(repo, ["rev-parse", "HEAD"]);

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.equal(snapshot.head, head);
		assert.deepEqual(treePaths(repo, snapshot.commit), ["sub-notes.txt", "tracked.txt", "untracked.txt"]);
		assert.equal(treeEntry(repo, snapshot.commit, "sub"), "", "the nested folder is absent from the tree");
		assert.equal(blob(repo, snapshot.commit, "tracked.txt"), "one edited\n");
		assert.deepEqual(snapshot.unsavedFolders, ["sub"]);
	});

	void it("finds a nested repository without commits inside an untracked folder", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		writeFileSync(join(repo, "a.txt"), "edited\n");
		mkdirSync(join(repo, "new"));
		writeFileSync(join(repo, "new", "file.txt"), "kept\n");
		initRepositoryWithoutCommits(join(repo, "new", "deep", "inner"));
		writeFileSync(join(repo, "new", "deep", "inner", "x.txt"), "never saved\n");

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt", "new/file.txt"]);
		assert.deepEqual(snapshot.unsavedFolders, ["new/deep/inner"]);
	});

	void it("records an untracked nested repository with a commit as a gitlink and lists it", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		const nested = createCommittedRepository(join(repo, "lib"), { "inside.txt": "never saved\n" });
		const nestedHead = gitLine(nested, ["rev-parse", "HEAD"]);
		initRepositoryWithoutCommits(join(repo, "empty"));

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.equal(treeEntry(repo, snapshot.commit, "lib"), `160000 commit ${nestedHead}\tlib`);
		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt", "lib"]);
		assert.deepEqual(snapshot.unsavedFolders, ["empty", "lib"], "both kinds, sorted");
	});

	void it("does not list a nested repository inside an ignored folder", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"), { ".gitignore": "ignored/\n" });
		initRepositoryWithoutCommits(join(repo, "ignored", "hidden"));
		writeFileSync(join(repo, "ignored", "hidden", "x.txt"), "ignored\n");
		const head = gitLine(repo, ["rev-parse", "HEAD"]);

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.equal(snapshot.commit, head);
		assert.deepEqual(snapshot.unsavedFolders, []);
	});

	void it("does not list a submodule recorded in HEAD, and a dirty one leaves the tree unchanged", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		createCommittedRepository(join(repo, "mod"), { "m.txt": "m\n" });
		gitOut(repo, ["add", "mod"]);
		gitOut(repo, ["commit", "--quiet", "--no-gpg-sign", "-m", "record the gitlink"]);
		writeFileSync(join(repo, "mod", "m.txt"), "dirty\n");
		writeFileSync(join(repo, "mod", "new.txt"), "untracked in the submodule\n");
		const head = gitLine(repo, ["rev-parse", "HEAD"]);

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.equal(snapshot.commit, head);
		assert.deepEqual(snapshot.unsavedFolders, []);
	});

	void it("excludes a nested folder whose name holds wildcard characters as a literal path", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		initRepositoryWithoutCommits(join(repo, "lib*"));
		writeFileSync(join(repo, "library.txt"), "kept\n");

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt", "library.txt"]);
		assert.deepEqual(snapshot.unsavedFolders, ["lib*"]);
	});

	void it("leaves out the pi-subagents cache folder when it lies inside the checkout, since it holds prompts and run environments", async (t) => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		const saved = process.env.PI_SUBAGENT_CACHE_DIR;
		t.after(() => {
			if (saved === undefined) delete process.env.PI_SUBAGENT_CACHE_DIR;
			else process.env.PI_SUBAGENT_CACHE_DIR = saved;
		});
		process.env.PI_SUBAGENT_CACHE_DIR = join(repo, "agent", "cache", "pi-subagents");
		mkdirSync(join(repo, "agent", "cache", "pi-subagents", "projects", "repo", "sessions", "s", "prompts"), {
			recursive: true,
		});
		writeFileSync(
			join(repo, "agent", "cache", "pi-subagents", "projects", "repo", "sessions", "s", "prompts", "task.md"),
			"secret task\n",
		);
		writeFileSync(join(repo, "agent", "settings.json"), "{}\n");

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt", "agent/settings.json"]);
	});

	void it("leaves out the cache's own folders when the cache folder is the checkout itself", async (t) => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		const saved = process.env.PI_SUBAGENT_CACHE_DIR;
		t.after(() => {
			if (saved === undefined) delete process.env.PI_SUBAGENT_CACHE_DIR;
			else process.env.PI_SUBAGENT_CACHE_DIR = saved;
		});
		process.env.PI_SUBAGENT_CACHE_DIR = repo;
		mkdirSync(join(repo, "projects", "repo", "sessions", "s", "prompts"), { recursive: true });
		writeFileSync(join(repo, "projects", "repo", "sessions", "s", "prompts", "task.md"), "secret task\n");
		mkdirSync(join(repo, "llm-verifier"));
		writeFileSync(join(repo, "llm-verifier", "marker.json"), "{}\n");
		writeFileSync(join(repo, "b.txt"), "kept\n");

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt", "b.txt"]);
	});

	void it("leaves out cache files even when they are already staged", async (t) => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		const saved = process.env.PI_SUBAGENT_CACHE_DIR;
		t.after(() => {
			if (saved === undefined) delete process.env.PI_SUBAGENT_CACHE_DIR;
			else process.env.PI_SUBAGENT_CACHE_DIR = saved;
		});
		const cache = join(repo, "agent", "cache", "pi-subagents");
		process.env.PI_SUBAGENT_CACHE_DIR = cache;
		mkdirSync(join(cache, "projects", "repo", "sessions", "s", "prompts"), { recursive: true });
		writeFileSync(join(cache, "projects", "repo", "sessions", "s", "prompts", "task.md"), "secret task\n");
		gitOut(repo, ["add", "agent"]);

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt"]);
		assert.match(gitOut(repo, ["diff", "--cached", "--name-only"]), /task\.md/, "the parent's own index is untouched");
	});

	void it("excludes exactly the nested repository when the parent's environment sets the pathspec options", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		initRepositoryWithoutCommits(join(repo, "sub"));
		writeFileSync(join(repo, "b.txt"), "b\n");
		const caseSensitive = !existsSync(join(repo, "A.TXT"));

		if (caseSensitive) {
			mkdirSync(join(repo, "SUB"));
			writeFileSync(join(repo, "SUB", "keep.txt"), "kept\n");
		}

		const expected = caseSensitive ? ["SUB/keep.txt", "a.txt", "b.txt"] : ["a.txt", "b.txt"];

		try {
			process.env.GIT_LITERAL_PATHSPECS = "1";
			process.env.GIT_ICASE_PATHSPECS = "1";
			const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

			assert.deepEqual(treePaths(repo, snapshot.commit), expected);
			assert.deepEqual(snapshot.unsavedFolders, ["sub"]);
		} finally {
			delete process.env.GIT_LITERAL_PATHSPECS;
			delete process.env.GIT_ICASE_PATHSPECS;
		}
	});

	void it("returns HEAD when nothing differs", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"), { ".gitignore": "*.log\n", "a.txt": "a\n" });
		writeFileSync(join(repo, "debug.log"), "ignored only\n");
		const head = gitLine(repo, ["rev-parse", "HEAD"]);

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.equal(snapshot.commit, head);
		assert.equal(snapshot.head, head);
		assert.equal(snapshot.tree, gitLine(repo, ["rev-parse", "HEAD^{tree}"]));
	});

	void it("snapshots a linked worktree through its own index", async () => {
		const outer = createTestDir();
		const repo = createCommittedRepository(join(outer, "repo"), { "a.txt": "a\n" });
		const linked = join(outer, "linked");
		gitOut(repo, ["worktree", "add", "--quiet", "-b", "linked", linked]);
		writeFileSync(join(linked, "a.txt"), "edited in linked\n");
		writeFileSync(join(linked, "b.txt"), "new in linked\n");
		const linkedIndex = join(repo, ".git", "worktrees", "linked", "index");
		const indexBefore = readFileSync(linkedIndex);
		const mainIndexBefore = readFileSync(join(repo, ".git", "index"));
		const linkedHead = gitLine(linked, ["rev-parse", "HEAD"]);

		const snapshot = await snapshotCheckout(await describeCheckout(linked), LAUNCH_SNAPSHOT);

		assert.ok(readFileSync(linkedIndex).equals(indexBefore));
		assert.ok(readFileSync(join(repo, ".git", "index")).equals(mainIndexBefore));
		assert.equal(snapshot.head, linkedHead);
		assert.equal(gitLine(repo, ["rev-parse", `${snapshot.commit}^`]), linkedHead);
		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt", "b.txt"]);
		assert.equal(blob(repo, snapshot.commit, "a.txt"), "edited in linked\n");
		assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "a\n", "the main checkout is untouched");
	});

	void it("commits with the fixed identity when the user has none configured", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		writeFileSync(join(repo, "new.txt"), "x\n");
		assert.throws(() => gitOut(repo, ["config", "--get", "user.email"]), /exit 1/, "no identity is configured");

		const snapshot = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

		assert.equal(gitLine(repo, ["log", "-1", "--format=%an <%ae>", snapshot.commit]), FIXED_IDENTITY);
		assert.equal(gitLine(repo, ["log", "-1", "--format=%cn <%ce>", snapshot.commit]), FIXED_IDENTITY);
	});

	void it("keeps the fixed identity when the parent's environment carries one, even an empty one", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		const inherited = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;

		try {
			for (const [index, key] of inherited.entries()) process.env[key] = `inherited-${index}@localhost`;
			writeFileSync(join(repo, "first.txt"), "x\n");
			const populated = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

			assert.equal(gitLine(repo, ["log", "-1", "--format=%an <%ae>", populated.commit]), FIXED_IDENTITY);
			assert.equal(gitLine(repo, ["log", "-1", "--format=%cn <%ce>", populated.commit]), FIXED_IDENTITY);

			process.env.GIT_AUTHOR_NAME = "";
			process.env.GIT_COMMITTER_NAME = "";
			writeFileSync(join(repo, "second.txt"), "y\n");
			const empty = await snapshotCheckout(await describeCheckout(repo), LAUNCH_SNAPSHOT);

			assert.equal(gitLine(repo, ["log", "-1", "--format=%an <%ae>", empty.commit]), FIXED_IDENTITY);
			assert.equal(gitLine(repo, ["log", "-1", "--format=%cn <%ce>", empty.commit]), FIXED_IDENTITY);
		} finally {
			for (const key of inherited) delete process.env[key];
		}
	});

	void it("handles a checkout whose path holds a newline", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "new\nline"), { "a.txt": "a\n" });
		writeFileSync(join(repo, "b.txt"), "b\n");

		const checkout = await describeCheckout(repo);
		const snapshot = await snapshotCheckout(checkout, LAUNCH_SNAPSHOT);

		assert.equal(checkout.topLevel, realpathSync(repo));
		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt", "b.txt"]);
	});

	void it("refuses a parent with sparse checkout enabled", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"), { "a.txt": "a\n", "sub/b.txt": "b\n" });
		gitOut(repo, ["sparse-checkout", "set", "--cone", "sub"]);
		const checkout = await describeCheckout(repo);

		await assert.rejects(snapshotCheckout(checkout, LAUNCH_SNAPSHOT), (error: Error) => {
			assert.ok(error instanceof ChildWorktreeError);
			assert.equal(error.code, "sparse-checkout");
			assert.match(error.message, /sparse checkout/i);
			assert.match(error.message, /not supported/);
			assert.ok(error.message.includes(checkout.topLevel));

			return true;
		});

		gitOut(repo, ["sparse-checkout", "disable"]);
		const snapshot = await snapshotCheckout(checkout, LAUNCH_SNAPSHOT);
		assert.equal(snapshot.commit, snapshot.head);
	});

	void it("fails in a repository without commits with an error that names the folder", async () => {
		const repo = join(createTestDir(), "repo");
		mkdirSync(repo);
		gitOut(repo, ["init", "--quiet", "--initial-branch=main"]);
		writeFileSync(join(repo, "a.txt"), "a\n");
		const checkout = await describeCheckout(repo);

		await assert.rejects(snapshotCheckout(checkout, LAUNCH_SNAPSHOT), (error: Error) => {
			assert.ok(error instanceof ChildWorktreeError);
			assert.equal(error.code, "no-commits");
			assert.ok(error.message.includes(checkout.topLevel));

			return true;
		});
	});

	void it("reports a HEAD that names a missing commit as unreadable, not as no commits", async () => {
		const missingCommit = "0123456789012345678901234567890123456789";
		const onBranch = createCommittedRepository(join(createTestDir(), "on-branch"));
		writeFileSync(join(onBranch, ".git", "refs", "heads", "main"), `${missingCommit}\n`);
		const detached = createCommittedRepository(join(createTestDir(), "detached"));
		writeFileSync(join(detached, ".git", "HEAD"), `${missingCommit}\n`);

		for (const repo of [onBranch, detached]) {
			// oxlint-disable-next-line no-await-in-loop -- two independent fixtures, checked one after the other for a readable failure.
			const checkout = await describeCheckout(repo);

			// oxlint-disable-next-line no-await-in-loop -- see above.
			await assert.rejects(resolveHead(checkout), (error: Error) => {
				assert.ok(error instanceof ChildWorktreeError);
				assert.equal(error.code, "repository-unreadable", error.message);
				assert.ok(error.message.includes(checkout.topLevel), error.message);

				return true;
			});
		}
	});
});
