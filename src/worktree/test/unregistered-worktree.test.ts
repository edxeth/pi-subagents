import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
	findLostRegistration,
	parseGitFile,
	pathsNotInCommit,
	removeUnregisteredWorktree,
} from "../unregistered-worktree.ts";
import {
	createCommittedRepository,
	gitLine,
	gitOut,
	isolateGitForSuite,
} from "../../../test/support/git-repository.ts";
import { assert, createTestDir, join } from "../../../test/support/index.ts";

/**
 * Worktree folders that Git lost track of: the folder stays after a failed
 * `git worktree remove` whose registration Git deleted anyway. Real
 * repositories; the registration is deleted by hand, as Git does.
 */

const BRANCH = "child";

interface LostWorktree {
	repo: string;
	commonDir: string;
	worktree: string;
	adminDir: string;
}

/** A repository with `files` committed and a worktree on `BRANCH` at that commit whose registration is gone. */
function loseWorktree(
	files: Readonly<Record<string, string>>,
	options: { repoName?: string; prepare?: (repo: string) => void } = {},
): LostWorktree {
	const outer = realpathSync(createTestDir());
	const repo = createCommittedRepository(join(outer, options.repoName ?? "repo"), files);
	options.prepare?.(repo);
	const commonDir = join(repo, ".git");
	const worktree = join(outer, "worktrees", "repo-0123456789ab", "c00000000001");
	gitOut(repo, ["worktree", "add", "--quiet", "-b", BRANCH, worktree]);
	const adminDir = join(commonDir, "worktrees", basename(worktree));

	return { repo, commonDir, worktree, adminDir };
}

function dropRegistration(lost: LostWorktree): void {
	rmSync(lost.adminDir, { recursive: true });
}

function write(root: string, relativePath: string, content: string): void {
	mkdirSync(dirname(join(root, relativePath)), { recursive: true });
	writeFileSync(join(root, relativePath), content);
}

async function removeLost(lost: LostWorktree): ReturnType<typeof removeUnregisteredWorktree> {
	const adminDir = await findLostRegistration(lost.commonDir, lost.worktree);

	assert.equal(adminDir, lost.adminDir, "the registration is found lost");

	return removeUnregisteredWorktree({
		commonDir: lost.commonDir,
		worktreePath: lost.worktree,
		branch: BRANCH,
		adminDir: lost.adminDir,
	});
}

void describe("worktrees Git lost track of", () => {
	isolateGitForSuite();

	// Git writes the admin path verbatim, and a folder name may hold a newline.
	void it("finds the lost registration of a repository whose path holds a newline", async () => {
		const lost = loseWorktree({ "a.txt": "a\n" }, { repoName: "repo\nname" });
		dropRegistration(lost);

		assert.equal(await findLostRegistration(lost.commonDir, lost.worktree), lost.adminDir);
	});

	// Without its .git file, nothing shows that a folder at the recorded path is still the child's worktree.
	void it("never takes a folder without a .git file, or a registered one, for a lost worktree", async () => {
		const lost = loseWorktree({ "a.txt": "a\n" });

		assert.equal(await findLostRegistration(lost.commonDir, lost.worktree), undefined, "still registered");

		dropRegistration(lost);
		rmSync(join(lost.worktree, ".git"));

		assert.equal(await findLostRegistration(lost.commonDir, lost.worktree), undefined, "no .git file");

		// A .git file of another lost worktree of the repository does not make this folder that worktree.
		writeFileSync(join(lost.worktree, ".git"), `gitdir: ${join(lost.commonDir, "worktrees", "c00000000099")}\n`);

		assert.equal(await findLostRegistration(lost.commonDir, lost.worktree), undefined, "another worktree's .git file");
	});

	// Git never reads into a gitlink folder, so only a look at the folder shows what removal would delete.
	void it("keeps a lost worktree with files in a gitlink folder", async () => {
		const lost = loseWorktree(
			{ "a.txt": "a\n" },
			{
				prepare: (repo) => {
					const head = gitLine(repo, ["rev-parse", "HEAD"]);
					gitOut(repo, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
					gitOut(repo, ["commit", "--quiet", "--no-gpg-sign", "-m", "gitlink"]);
				},
			},
		);

		write(lost.worktree, "module/unsaved.txt", "only here\n");
		dropRegistration(lost);

		const outcome = await removeLost(lost);

		assert.equal(outcome.kind, "kept");
		assert.match(outcome.kind === "kept" ? outcome.reason : "", /gitlink folders.*module/);
		assert.equal(readFileSync(join(lost.worktree, "module", "unsaved.txt"), "utf8"), "only here\n");
	});

	// core.ignorecase=true on a case-sensitive file system would hide a name that differs only in case.
	void it("keeps a lost worktree with a file named like a tracked one in another case, whatever core.ignorecase says", async () => {
		const lost = loseWorktree(
			{ "notes.txt": "base\n" },
			{
				prepare: (repo) => gitOut(repo, ["config", "core.ignorecase", "true"]),
			},
		);

		writeFileSync(join(lost.worktree, "NOTES.txt"), "only here\n");
		dropRegistration(lost);

		const outcome = await removeLost(lost);

		assert.equal(outcome.kind, "kept", JSON.stringify(outcome));
		assert.equal(readFileSync(join(lost.worktree, "NOTES.txt"), "utf8"), "only here\n");
	});

	// The preservation rule: the folder goes only when every file that is not ignored is on the branch as it is.
	void it("deletes a lost worktree exactly when the branch holds all of its files that are not ignored", async () => {
		const name = fc.constantFrom("a.txt", "b.txt", "dir/c.txt");
		const content = fc.constantFrom("base\n", "changed\n", "other\n");

		const change = fc.record({
			edits: fc.dictionary(name, fc.option(content, { nil: null }), { maxKeys: 3 }),
			added: fc.dictionary(fc.constantFrom("new.txt", "dir/new.txt", "x/y.txt"), content, { maxKeys: 2 }),
			ignored: fc.boolean(),
		});

		await fc.assert(
			fc.asyncProperty(change, async ({ edits, added, ignored }) => {
				const files = { "a.txt": "base\n", "b.txt": "base\n", "dir/c.txt": "base\n", ".gitignore": "*.log\n" };
				const committed = new Map(Object.entries(files));

				const lost = loseWorktree(files);

				for (const [path, next] of Object.entries(edits)) {
					if (next === null) rmSync(join(lost.worktree, path));
					else write(lost.worktree, path, next);
				}

				for (const [path, next] of Object.entries(added)) write(lost.worktree, path, next);

				if (ignored) write(lost.worktree, "debug.log", "disposable\n");

				dropRegistration(lost);

				// Independent oracle: an added file, or a file whose content differs from the commit, is not on the branch.
				const unsaved =
					Object.keys(added).length > 0 ||
					Object.entries(edits).some(([path, next]) => next !== null && next !== committed.get(path));

				const outcome = await removeLost(lost);

				assert.equal(outcome.kind, unsaved ? "kept" : "removed", JSON.stringify({ edits, added, outcome }));
				assert.equal(existsSync(lost.worktree), unsaved);

				for (const [path, next] of unsaved ? Object.entries(added) : []) {
					assert.equal(readFileSync(join(lost.worktree, path), "utf8"), next, `${path} stays as it was`);
				}
			}),
			{ numRuns: 25 },
		);
	});

	void it("reads back every path from the gitfile Git writes for it", () => {
		fc.assert(
			fc.property(fc.string({ minLength: 1, unit: "binary" }), (path) => {
				assert.equal(parseGitFile(`gitdir: ${path}\n`), path);
			}),
		);
		fc.assert(
			fc.property(fc.string(), (text) => {
				fc.pre(!text.startsWith("gitdir: "));
				assert.equal(parseGitFile(text), undefined);
			}),
		);
	});

	void it("lists the path of every change but a deletion, in order, from name-status records", () => {
		const change = fc.record({ status: fc.constantFrom("A", "M", "D", "T"), path: fc.string({ minLength: 1 }) });

		fc.assert(
			fc.property(fc.array(change), (changes) => {
				const records = changes.flatMap(({ status, path }) => [status, path]);

				assert.deepEqual(
					pathsNotInCommit(records),
					changes.filter(({ status }) => status !== "D").map(({ path }) => path),
				);
			}),
		);
	});
});
