import { mkdirSync } from "node:fs";
import { describe, it } from "node:test";
import { git, GitError, runGit, splitNul } from "../git.ts";
import { createCommittedRepository, gitLine, isolateGitForSuite } from "../../../test/support/git-repository.ts";
import { assert, createTestDir, join } from "../../../test/support/index.ts";

void describe("worktree git runner", () => {
	isolateGitForSuite();

	void it("drops inherited GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, and GIT_COMMON_DIR unless a call sets them", async () => {
		const outer = createTestDir();
		const repo = createCommittedRepository(join(outer, "repo"));
		const other = createCommittedRepository(join(outer, "other"), { "b.txt": "beta\n" });
		const repoHead = gitLine(repo, ["rev-parse", "HEAD"]);
		const otherHead = gitLine(other, ["rev-parse", "HEAD"]);
		assert.notEqual(repoHead, otherHead);
		// The fixture helpers inherit process.env too, so every expectation is computed above this line.
		process.env.GIT_DIR = join(other, ".git");
		process.env.GIT_WORK_TREE = other;
		process.env.GIT_INDEX_FILE = join(other, ".git", "index");
		process.env.GIT_COMMON_DIR = join(other, ".git");

		try {
			assert.equal((await git(repo, ["rev-parse", "HEAD"])).trim(), repoHead);

			const redirected = await git(repo, ["rev-parse", "HEAD"], { env: { GIT_DIR: join(other, ".git") } });

			assert.equal(redirected.trim(), otherHead, "a call's own GIT_DIR applies");
		} finally {
			delete process.env.GIT_DIR;
			delete process.env.GIT_WORK_TREE;
			delete process.env.GIT_INDEX_FILE;
			delete process.env.GIT_COMMON_DIR;
		}
	});

	void it("reports a failed command with the command, the folder, and Git's stderr", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));

		await assert.rejects(git(repo, ["rev-parse", "--verify", "no-such-ref"]), (error: Error) => {
			assert.ok(error instanceof GitError);
			assert.equal(error.cwd, repo);
			assert.deepEqual(error.args, ["rev-parse", "--verify", "no-such-ref"]);
			assert.equal(error.status, 128);
			assert.match(error.stderr, /fatal: Needed a single revision/);
			assert.match(error.message, /^git rev-parse --verify no-such-ref failed \(exit 128\) in /);
			assert.ok(error.message.includes(repo));
			assert.match(error.message, /Needed a single revision/);

			return true;
		});

		const outcome = await runGit(repo, ["rev-parse", "--verify", "--quiet", "no-such-ref"]);

		assert.equal(outcome.status, 1, "runGit reports the status instead of throwing");
	});

	void it("names a missing git executable", async () => {
		const empty = join(createTestDir(), "no-git-here");
		mkdirSync(empty);
		process.env.PATH = empty;

		await assert.rejects(runGit(empty, ["--version"]), (error: Error) => {
			assert.ok(error instanceof GitError);
			assert.match(error.message, /git executable not found on PATH/);
			assert.equal(error.status, null);

			return true;
		});
	});

	void it("writes the call's input to Git's standard input", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));

		const hash = await git(repo, ["hash-object", "--stdin"], { input: "hello\n" });

		assert.equal(hash.trim(), "ce013625030ba8dba906f756967f9e9ca394464a");
	});

	void it("keeps Git's diagnostic when Git exits before reading a large input", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		// Larger than a pipe buffer, so the write is still pending when Git rejects its options and exits.
		const input = "x".repeat(8 * 1024 * 1024);

		await assert.rejects(git(repo, ["hash-object", "--stdin", "--no-such-option"], { input }), (error: Error) => {
			assert.ok(error instanceof GitError);
			assert.equal(error.status, 129);
			assert.match(error.stderr, /unknown option/);
			assert.match(error.message, /unknown option/);

			return true;
		});
	});

	void it("splits NUL-terminated output into records", () => {
		assert.deepEqual(splitNul("a\0b c\0"), ["a", "b c"]);
		assert.deepEqual(splitNul(""), []);
		assert.deepEqual(splitNul("only\0"), ["only"]);
	});
});
