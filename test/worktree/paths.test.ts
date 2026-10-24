import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { describe, it } from "node:test";
import { ChildWorktreeError } from "../../src/worktree/errors.ts";
import {
	assertWorktreeRootOutsideCheckouts,
	childBranchName,
	childWorktreePath,
	describeCheckout,
	listProtectedRoots,
	listRepositoryCheckouts,
	pathForms,
	repositoryKey,
	rescueBranchName,
	resolveWorktreeRoot,
	shortChildId,
} from "../../src/worktree/paths.ts";
import { createCommittedRepository, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";

function assertChildWorktreeError(error: Error, code: string, namedPath: string): true {
	assert.ok(
		error instanceof ChildWorktreeError,
		`expected ChildWorktreeError, got ${error.constructor.name}: ${error.message}`,
	);
	assert.equal(error.code, code);
	assert.ok(error.message.includes(namedPath), `expected the message to name ${namedPath}: ${error.message}`);

	return true;
}

void describe("worktree paths: checkouts", () => {
	isolateGitForSuite();

	void it("fails outside a Git repository with an error that names the folder", async () => {
		const plain = join(createTestDir(), "plain");
		mkdirSync(plain);

		await assert.rejects(describeCheckout(plain), (error: Error) =>
			assertChildWorktreeError(error, "not-a-repository", plain),
		);
	});

	// A mistyped agent cwd must fail clearly, not fall back and then fail to start the child there.
	void it("fails for a folder that does not exist with its own error that names it", async () => {
		const missing = join(createTestDir(), "missing");

		await assert.rejects(describeCheckout(missing), (error: Error) =>
			assertChildWorktreeError(error, "folder-missing", missing),
		);
	});

	// Git answers "not a git repository" for a repository whose HEAD it cannot read; that is a damaged repository, not none.
	void it("reports a repository whose HEAD Git does not recognize as unreadable, from its top and a subfolder", async () => {
		const missingHead = createCommittedRepository(join(createTestDir(), "missing-head"));
		rmSync(join(missingHead, ".git", "HEAD"));
		const garbageHead = createCommittedRepository(join(createTestDir(), "garbage-head"));
		writeFileSync(join(garbageHead, ".git", "HEAD"), "garbage\n");
		mkdirSync(join(garbageHead, "sub"));

		for (const folder of [missingHead, garbageHead, join(garbageHead, "sub")]) {
			// oxlint-disable-next-line no-await-in-loop -- independent fixtures, checked one after the other for a readable failure.
			await assert.rejects(describeCheckout(folder), (error: Error) =>
				assertChildWorktreeError(error, "repository-unreadable", folder),
			);
		}
	});

	// Git's discovery stops before a GIT_CEILING_DIRECTORIES entry; a .git above it is not this folder's repository.
	void it("looks for a .git entry only where Git's own discovery looks", async () => {
		const damaged = createCommittedRepository(join(createTestDir(), "damaged"));
		rmSync(join(damaged, ".git", "HEAD"));
		const sub = join(damaged, "sub");
		mkdirSync(sub);
		const saved = process.env.GIT_CEILING_DIRECTORIES;
		process.env.GIT_CEILING_DIRECTORIES = damaged;

		try {
			await assert.rejects(describeCheckout(sub), (error: Error) =>
				assertChildWorktreeError(error, "not-a-repository", sub),
			);
		} finally {
			if (saved === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
			else process.env.GIT_CEILING_DIRECTORIES = saved;
		}
	});

	// Git drops a ceiling it cannot canonicalize, and does not resolve links in entries after an empty one.
	void it("keeps looking for a .git entry past ceilings that Git itself ignores", async () => {
		const outer = realpathSync(createTestDir());
		const repo = createCommittedRepository(join(outer, "repo"));
		const sub = join(repo, "sub");
		mkdirSync(sub);
		symlinkSync(repo, join(outer, "alias"));
		const saved = process.env.GIT_CEILING_DIRECTORIES;

		try {
			// Written by hand: join() would collapse "absent/.." to the repository itself, a real ceiling.
			for (const ceilings of [
				`${repo}/absent/..`,
				`:${join(outer, "alias")}`,
				`:${repo}/absent/..`,
				`:${repo}//`,
				`:${repo}/.`,
				`:${repo}/sub/..`,
				`:${outer}//repo`,
			]) {
				process.env.GIT_CEILING_DIRECTORIES = ceilings;
				writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
				// oxlint-disable-next-line no-await-in-loop -- each ceiling setting is one case; Git must reach the repository first.
				assert.equal((await describeCheckout(sub)).topLevel, repo, `Git reaches the repository with ${ceilings}`);
				writeFileSync(join(repo, ".git", "HEAD"), "garbage\n");
				// oxlint-disable-next-line no-await-in-loop -- see above
				await assert.rejects(describeCheckout(sub), (error: Error) =>
					assertChildWorktreeError(error, "repository-unreadable", sub),
				);
			}
		} finally {
			if (saved === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
			else process.env.GIT_CEILING_DIRECTORIES = saved;
		}
	});

	void it("recognizes a folder outside any repository under a translated Git", async () => {
		const plain = join(createTestDir(), "plain");
		mkdirSync(plain);
		const saved = { LANGUAGE: process.env.LANGUAGE, LC_ALL: process.env.LC_ALL };
		// Git translates "not a git repository" through gettext; LANGUAGE picks German where an en_US locale exists.
		process.env.LANGUAGE = "de";
		process.env.LC_ALL = "en_US.UTF-8";

		try {
			await assert.rejects(describeCheckout(plain), (error: Error) =>
				assertChildWorktreeError(error, "not-a-repository", plain),
			);
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	// Only Git's own "not a git repository" answer means no repository; any other refusal is a broken repository.
	void it("reports a repository that Git cannot read as unreadable, naming the folder", async () => {
		const brokenLink = join(createTestDir(), "broken-link");
		mkdirSync(brokenLink);
		writeFileSync(join(brokenLink, ".git"), `gitdir: ${join(brokenLink, "missing")}\n`);
		const badConfig = createCommittedRepository(join(createTestDir(), "bad-config"));
		writeFileSync(join(badConfig, ".git", "config"), "[core\n");
		// Git quotes this folder's path in its error, so the words "not a git repository (or any ..." appear in stderr.
		const quoting = join(createTestDir(), "not a git repository (or any of the parent directories");
		mkdirSync(quoting);
		writeFileSync(join(quoting, ".git"), `gitdir: ${join(quoting, "missing")}\n`);

		for (const folder of [brokenLink, badConfig, quoting]) {
			// oxlint-disable-next-line no-await-in-loop -- two independent fixtures, checked one after the other for a readable failure.
			await assert.rejects(describeCheckout(folder), (error: Error) =>
				assertChildWorktreeError(error, "repository-unreadable", folder),
			);
		}
	});

	void it("describes a subdirectory by the top-level real path, the common dir, and the relative path", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "repo"));
		const deep = join(repo, "src", "deep");
		mkdirSync(deep, { recursive: true });

		const checkout = await describeCheckout(deep);

		assert.equal(checkout.topLevel, realpathSync(repo));
		assert.equal(checkout.commonDir, join(realpathSync(repo), ".git"));
		assert.equal(checkout.relativePath, join("src", "deep"));

		const top = await describeCheckout(repo);

		assert.equal(top.topLevel, realpathSync(repo));
		assert.equal(top.relativePath, "");
	});

	void it("keeps newlines in the top-level path and the relative path", async () => {
		const repo = createCommittedRepository(join(createTestDir(), "new\nline repo"));
		const sub = join(repo, "part\none");
		mkdirSync(sub);

		const checkout = await describeCheckout(sub);

		assert.equal(checkout.topLevel, realpathSync(repo));
		assert.equal(checkout.commonDir, join(realpathSync(repo), ".git"));
		assert.equal(checkout.relativePath, "part\none");
		assert.deepEqual(await listRepositoryCheckouts(sub), [realpathSync(repo)]);
	});

	void it("describes a linked worktree with the main checkout's common dir", async () => {
		const outer = createTestDir();
		const repo = createCommittedRepository(join(outer, "repo"));
		const linked = join(outer, "linked");
		gitOut(repo, ["worktree", "add", "--quiet", "-b", "linked", linked]);
		mkdirSync(join(linked, "pkg"));

		const checkout = await describeCheckout(join(linked, "pkg"));

		assert.equal(checkout.topLevel, realpathSync(linked));
		assert.equal(checkout.commonDir, join(realpathSync(repo), ".git"));
		assert.equal(checkout.relativePath, "pkg");
	});

	void it("compares paths by real path, as macOS /var and /private/var need", async () => {
		// The alias folder stands in for /var, the real folder for /private/var.
		const outer = createTestDir();
		const real = join(outer, "private-var");
		mkdirSync(real);
		const alias = join(outer, "var");
		symlinkSync(real, alias);
		const repo = createCommittedRepository(join(real, "repo"));
		mkdirSync(join(repo, "pkg"));

		const checkout = await describeCheckout(join(alias, "repo", "pkg"));

		assert.equal(checkout.topLevel, realpathSync(repo));
		assert.equal(checkout.commonDir, join(realpathSync(repo), ".git"));
		assert.equal(checkout.relativePath, "pkg");

		const checkouts = await listRepositoryCheckouts(join(alias, "repo"));
		const rootThroughAlias = join(alias, "repo", "worktrees");

		await assert.rejects(assertWorktreeRootOutsideCheckouts(rootThroughAlias, checkouts), (error: Error) =>
			assertChildWorktreeError(error, "root-inside-checkout", rootThroughAlias),
		);
		assert.equal(repositoryKey(checkout.commonDir), repositoryKey((await describeCheckout(repo)).commonDir));
	});

	void it("lists every checkout of the repository", async () => {
		const outer = createTestDir();
		const repo = createCommittedRepository(join(outer, "repo"));
		const linked = join(outer, "linked");
		gitOut(repo, ["worktree", "add", "--quiet", "-b", "linked", linked]);

		const fromMain = await listRepositoryCheckouts(repo);
		const fromLinked = await listRepositoryCheckouts(linked);

		assert.deepEqual(fromMain, [realpathSync(repo), realpathSync(linked)]);
		assert.deepEqual(fromLinked, fromMain);
	});

	void it("rejects a worktree root inside any checkout and suggests PI_SUBAGENT_WORKTREE_DIR", async () => {
		const outer = createTestDir();
		const repo = createCommittedRepository(join(outer, "repo"));
		const linked = join(outer, "linked");
		gitOut(repo, ["worktree", "add", "--quiet", "-b", "linked", linked]);
		const checkouts = await listRepositoryCheckouts(repo);

		for (const inside of [repo, join(repo, "worktrees"), join(linked, "nested", "not-yet-created")]) {
			// Sequential on purpose: each rejection is asserted on its own.
			// oxlint-disable-next-line no-await-in-loop
			await assert.rejects(assertWorktreeRootOutsideCheckouts(inside, checkouts), (error: Error) => {
				assertChildWorktreeError(error, "root-inside-checkout", inside);
				assert.match(error.message, /PI_SUBAGENT_WORKTREE_DIR/);

				return true;
			});
		}

		// A sibling whose name only starts with a checkout's name is outside it.
		await assertWorktreeRootOutsideCheckouts(join(outer, "repo-worktrees"), checkouts);
		await assertWorktreeRootOutsideCheckouts(join(outer, "elsewhere", "worktrees"), checkouts);
	});

	void it("lists protected roots in their given, real, and ~/ forms", async () => {
		const outer = createTestDir();
		const home = join(outer, "home");
		mkdirSync(home, { recursive: true });
		const repo = createCommittedRepository(join(home, "repo"));
		const linked = join(home, "linked");
		gitOut(repo, ["worktree", "add", "--quiet", "-b", "linked", linked]);
		// Git records the real path at `worktree add`; a link put in its place afterwards
		// (as macOS does with /var) makes the recorded path an alias of the real one.
		const moved = join(outer, "moved-linked");
		renameSync(linked, moved);
		symlinkSync(moved, linked);

		const roots = await listProtectedRoots(repo, home);

		assert.ok(roots.includes(realpathSync(repo)), `main real path missing: ${roots.join(", ")}`);
		assert.ok(roots.includes("~/repo"), `main ~/ form missing: ${roots.join(", ")}`);
		assert.ok(roots.includes(linked), `linked given path missing: ${roots.join(", ")}`);
		assert.ok(roots.includes(realpathSync(moved)), `linked real path missing: ${roots.join(", ")}`);
		assert.ok(roots.includes("~/linked"), `linked ~/ form missing: ${roots.join(", ")}`);
		assert.ok(!roots.includes(home));
		assert.equal(new Set(roots).size, roots.length, "no duplicates");
	});
});

void describe("worktree paths: root and names", () => {
	void it("uses PI_SUBAGENT_WORKTREE_DIR, else <agent dir>/worktrees", () => {
		assert.equal(resolveWorktreeRoot({ PI_SUBAGENT_WORKTREE_DIR: "/tmp/wt", PI_CODING_AGENT_DIR: "/cfg" }), "/tmp/wt");
		assert.equal(resolveWorktreeRoot({ PI_CODING_AGENT_DIR: "/cfg" }), "/cfg/worktrees");
		assert.equal(resolveWorktreeRoot({}), join(homedir(), ".pi", "agent", "worktrees"));
		assert.equal(
			resolveWorktreeRoot({ PI_SUBAGENT_WORKTREE_DIR: "   ", PI_CODING_AGENT_DIR: "/cfg" }),
			"/cfg/worktrees",
			"a blank override is unset",
		);
		assert.ok(resolveWorktreeRoot({ PI_SUBAGENT_WORKTREE_DIR: "relative/wt" }).startsWith("/"), "the root is absolute");
	});

	void it("keys a repository by its name and a hash of the common dir", () => {
		const key = repositoryKey("/home/me/code/my repo/.git");

		assert.match(key, /^my-repo-[0-9a-f]{12}$/);
		assert.equal(key, repositoryKey("/home/me/code/my repo/.git"), "stable");
		assert.notEqual(key, repositoryKey("/home/me/other/my repo/.git"), "a different repository with the same name");
		assert.match(repositoryKey("/srv/git/project.git"), /^project-[0-9a-f]{12}$/, "a separate git dir");
	});

	void it("names the child folder and branch", () => {
		assert.equal(
			childWorktreePath("/root", "repo-0123456789ab", "abcdef012345"),
			"/root/repo-0123456789ab/abcdef012345",
		);
		assert.equal(childBranchName("reviewer", "abcdef012345"), "pi-subagents/reviewer/abcdef012345");
	});

	void it("makes the branch name valid for any agent name", () => {
		const scratch = createTestDir();

		const cases: Array<[agent: string, expected: string]> = [
			["..odd agent~^:?*[\\name..lock", "pi-subagents/odd-agent-name/abcdef012345"],
			["reviewer.lock.lock", "pi-subagents/reviewer/abcdef012345"],
			["x.lock.", "pi-subagents/x/abcdef012345"],
			["a.lock-.lock", "pi-subagents/a/abcdef012345"],
			["---", "pi-subagents/agent/abcdef012345"],
			[".lock", "pi-subagents/lock/abcdef012345"],
		];

		for (const [agent, expected] of cases) {
			const branch = childBranchName(agent, "abcdef012345");

			assert.equal(branch, expected, `agent name ${JSON.stringify(agent)}`);
			// Git is the oracle for validity.
			gitOut(scratch, ["check-ref-format", "--branch", branch]);
		}
	});

	void it("names a rescue branch after the child branch with a -rescue-<n> suffix, sanitized the same way", () => {
		const scratch = createTestDir();

		const cases: Array<[agent: string, n: number, expected: string]> = [
			["reviewer", 1, "pi-subagents/reviewer/abcdef012345-rescue-1"],
			["reviewer", 12, "pi-subagents/reviewer/abcdef012345-rescue-12"],
			["..odd agent~^:?*[\\name..lock", 2, "pi-subagents/odd-agent-name/abcdef012345-rescue-2"],
			["---", 3, "pi-subagents/agent/abcdef012345-rescue-3"],
		];

		for (const [agent, n, expected] of cases) {
			const branch = rescueBranchName(agent, "abcdef012345", n);

			assert.equal(branch, expected, `agent name ${JSON.stringify(agent)}, n = ${n}`);
			gitOut(scratch, ["check-ref-format", "--branch", branch]);
		}
	});

	void it("shortens a child session id to its first 12 hex digits", () => {
		assert.equal(shortChildId("3f2a9c1e-7b4d-4e8a-9c2b-1d5e6f7a8b9c"), "3f2a9c1e7b4d");
		assert.equal(shortChildId("5c6ead3f-060117c5-bd307618-58d7"), "5c6ead3f0601");
		assert.throws(() => shortChildId("short"), /session id/);
	});

	void it("expands a path to its given, real, and ~/ forms", async () => {
		const outer = createTestDir();
		const home = join(outer, "home");
		const real = join(home, "real");
		mkdirSync(real, { recursive: true });
		const alias = join(outer, "alias");
		symlinkSync(real, alias);

		const forms = await pathForms(join(alias, "repo"), home);

		assert.deepEqual(
			new Set(forms),
			new Set([join(alias, "repo"), join(realpathSync(real), "repo"), `~/${join("real", "repo")}`]),
		);
		assert.deepEqual(new Set(await pathForms(home, home)), new Set([home, realpathSync(home), "~"]));

		// A home folder that is itself a link: Git records real paths, so the real spelling must still map to ~/.
		const homeAlias = join(outer, "home-alias");
		symlinkSync(home, homeAlias);
		const realRepo = join(realpathSync(home), "repo");
		assert.deepEqual(new Set(await pathForms(realRepo, homeAlias)), new Set([realRepo, "~/repo"]));
		assert.deepEqual(
			new Set(await pathForms(join(homeAlias, "repo"), homeAlias)),
			new Set([join(homeAlias, "repo"), realRepo, "~/repo"]),
		);
		assert.deepEqual(
			new Set(await pathForms(join(outer, "outside"), home)),
			new Set([join(outer, "outside"), join(realpathSync(outer), "outside")]),
		);
	});
});
