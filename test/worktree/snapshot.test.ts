import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { ChildWorktreeError } from "../../src/worktree/errors.ts";
import { describeCheckout } from "../../src/worktree/paths.ts";
import { snapshotCheckout } from "../../src/worktree/snapshot.ts";
import { createCommittedRepository, gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";

const FIXED_IDENTITY = "pi-subagents <pi-subagents@localhost>";

function treePaths(repo: string, commit: string): string[] {
	return gitOut(repo, ["ls-tree", "-r", "--name-only", commit]).trim().split("\n").toSorted();
}

function blob(repo: string, commit: string, path: string): string {
	return gitOut(repo, ["show", `${commit}:${path}`]);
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

		const snapshot = await snapshotCheckout(await describeCheckout(repo));

		// No Git command may run between the snapshot and this read: `git status` would refresh the index.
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
		assert.equal(gitLine(repo, ["rev-parse", "HEAD"]), head, "HEAD did not move");
		assert.equal(gitLine(repo, ["rev-parse", "main"]), head, "the branch did not move");

		// Working files and index flags are as the parent left them.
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
	});

	void it("returns HEAD when nothing differs", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"), { ".gitignore": "*.log\n", "a.txt": "a\n" });
		writeFileSync(join(repo, "debug.log"), "ignored only\n");
		const head = gitLine(repo, ["rev-parse", "HEAD"]);

		const snapshot = await snapshotCheckout(await describeCheckout(repo));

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

		const snapshot = await snapshotCheckout(await describeCheckout(linked));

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

		const snapshot = await snapshotCheckout(await describeCheckout(repo));

		assert.equal(gitLine(repo, ["log", "-1", "--format=%an <%ae>", snapshot.commit]), FIXED_IDENTITY);
		assert.equal(gitLine(repo, ["log", "-1", "--format=%cn <%ce>", snapshot.commit]), FIXED_IDENTITY);
	});

	void it("keeps the fixed identity when the parent's environment carries one, even an empty one", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		const inherited = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;

		try {
			for (const [index, key] of inherited.entries()) process.env[key] = `inherited-${index}@localhost`;
			writeFileSync(join(repo, "first.txt"), "x\n");
			const populated = await snapshotCheckout(await describeCheckout(repo));

			assert.equal(gitLine(repo, ["log", "-1", "--format=%an <%ae>", populated.commit]), FIXED_IDENTITY);
			assert.equal(gitLine(repo, ["log", "-1", "--format=%cn <%ce>", populated.commit]), FIXED_IDENTITY);

			// Git rejects an empty ident name; the snapshot must not inherit it.
			process.env.GIT_AUTHOR_NAME = "";
			process.env.GIT_COMMITTER_NAME = "";
			writeFileSync(join(repo, "second.txt"), "y\n");
			const empty = await snapshotCheckout(await describeCheckout(repo));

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
		const snapshot = await snapshotCheckout(checkout);

		assert.equal(checkout.topLevel, realpathSync(repo));
		assert.deepEqual(treePaths(repo, snapshot.commit), ["a.txt", "b.txt"]);
	});

	void it("refuses a parent with sparse checkout enabled", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"), { "a.txt": "a\n", "sub/b.txt": "b\n" });
		gitOut(repo, ["sparse-checkout", "set", "--cone", "sub"]);
		const checkout = await describeCheckout(repo);

		await assert.rejects(snapshotCheckout(checkout), (error: Error) => {
			assert.ok(error instanceof ChildWorktreeError);
			assert.equal(error.code, "sparse-checkout");
			assert.match(error.message, /sparse checkout/i);
			assert.match(error.message, /not supported/);
			assert.ok(error.message.includes(checkout.topLevel));

			return true;
		});

		gitOut(repo, ["sparse-checkout", "disable"]);
		const snapshot = await snapshotCheckout(checkout);
		assert.equal(snapshot.commit, snapshot.head);
	});

	void it("fails in a repository without commits with an error that names the folder", async () => {
		const repo = join(createTestDir(), "repo");
		mkdirSync(repo);
		gitOut(repo, ["init", "--quiet", "--initial-branch=main"]);
		writeFileSync(join(repo, "a.txt"), "a\n");
		const checkout = await describeCheckout(repo);

		await assert.rejects(snapshotCheckout(checkout), (error: Error) => {
			assert.ok(error instanceof ChildWorktreeError);
			assert.equal(error.code, "no-commits");
			assert.ok(error.message.includes(checkout.topLevel));

			return true;
		});
	});
});
