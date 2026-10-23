import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "node:test";
import { ChildWorktreeError } from "../../src/worktree/errors.ts";
import { copyWorktreeIncludes } from "../../src/worktree/include.ts";
import { listProtectedRoots } from "../../src/worktree/paths.ts";
import { createCommittedRepository, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";

interface ChildFixture {
	outer: string;
	parent: string;
	worktree: string;
}

const CHILD_BRANCH = "pi-subagents/worker/abcdef012345";

function writeFile(root: string, relativePath: string, content: string, mode?: number): void {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);

	if (mode !== undefined) chmodSync(file, mode);
}

function link(root: string, relativePath: string, target: string): void {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	symlinkSync(target, file);
}

/**
 * A parent checkout whose committed files are `files`, after `prepare` has
 * added its ignored and untracked content, and a child worktree created from
 * HEAD the way create.ts will create it: locked, on its own branch, outside the parent.
 */
function createChild(
	files: Readonly<Record<string, string>>,
	prepare: (parent: string, outer: string) => void,
): ChildFixture {
	const outer = realpathSync(createTestDir());
	const parent = createCommittedRepository(join(outer, "repo"), files);
	prepare(parent, outer);
	const worktree = join(outer, "worktrees", "repo-0123456789ab", "abcdef012345");
	gitOut(parent, [
		"worktree",
		"add",
		"--quiet",
		"--lock",
		"--reason",
		"pi-subagents",
		"-b",
		CHILD_BRANCH,
		worktree,
		"HEAD",
	]);

	return { outer, parent, worktree };
}

async function copyIncludes(child: ChildFixture): Promise<string[]> {
	return copyWorktreeIncludes({
		parentRoot: child.parent,
		worktreePath: child.worktree,
		protectedRoots: await listProtectedRoots(child.parent),
	});
}

function assertIncludeError(error: Error, code: string, named: readonly string[]): true {
	assert.ok(
		error instanceof ChildWorktreeError,
		`expected ChildWorktreeError, got ${error.constructor.name}: ${error.message}`,
	);
	assert.equal(error.code, code);

	for (const name of named)
		assert.ok(error.message.includes(name), `expected the message to name ${name}: ${error.message}`);

	return true;
}

function untrackedEntries(worktree: string): string[] {
	const status = gitOut(worktree, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);

	return status.split("\n").filter((line) => line.startsWith("??"));
}

void describe("worktree include copies", () => {
	isolateGitForSuite();

	void it("copies nothing when the parent has no .worktreeinclude", async () => {
		const child = createChild({ ".gitignore": "*.env\n", "a.txt": "a\n" }, (parent) => {
			writeFile(parent, "secret.env", "s\n");
		});

		assert.deepEqual(await copyIncludes(child), []);
		assert.ok(!existsSync(join(child.worktree, "secret.env")));
	});

	void it("copies the listed ignored files with their modes and leaves unlisted, untracked, and tracked files alone", async () => {
		const child = createChild(
			{
				".gitignore": "node_modules/\nbuild/\n*.log\n.env\n",
				".worktreeinclude":
					".env\nbuild/config.json\nnode_modules/pkg/\nnode_modules/.bin/\nsettings.json\nnotes.txt\n",
				"settings.json": "tracked\n",
			},
			(parent) => {
				writeFile(parent, ".env", "TOKEN=1\n", 0o600);
				writeFile(parent, "build/config.json", "{}\n", 0o644);
				writeFile(parent, "build/output.bin", "unlisted in an ignored folder\n");
				writeFile(parent, "debug.log", "unlisted ignored file\n");
				writeFile(parent, "node_modules/pkg/package.json", '{ "name": "pkg", "type": "commonjs" }\n');
				writeFile(
					parent,
					"node_modules/pkg/bin/tool.js",
					'#!/usr/bin/env node\nconst { message } = require("../lib/message.js");\nconsole.log(message);\n',
					0o755,
				);
				writeFile(parent, "node_modules/pkg/lib/message.js", 'exports.message = "tool ran from its copy";\n');
				link(parent, "node_modules/.bin/tool", "../pkg/bin/tool.js");
				writeFile(parent, "node_modules/unlisted/index.js", "unlisted sibling folder\n");
				writeFile(parent, "notes.txt", "untracked, not ignored\n");
			},
		);

		// The parent's files change after the child exists; a copy of a tracked file would carry the change.
		writeFileSync(join(child.parent, "settings.json"), "edited in the parent after launch\n");

		const copied = await copyIncludes(child);

		assert.deepEqual(copied.toSorted(), [
			".env",
			"build/config.json",
			"node_modules/.bin/tool",
			"node_modules/pkg/bin/tool.js",
			"node_modules/pkg/lib/message.js",
			"node_modules/pkg/package.json",
		]);
		assert.equal(readFileSync(join(child.worktree, ".env"), "utf8"), "TOKEN=1\n");
		assert.equal(statSync(join(child.worktree, ".env")).mode & 0o777, 0o600);
		assert.equal(statSync(join(child.worktree, "build/config.json")).mode & 0o777, 0o644);
		assert.equal(statSync(join(child.worktree, "node_modules/pkg/bin/tool.js")).mode & 0o777, 0o755);
		assert.ok(
			!existsSync(join(child.worktree, "build/output.bin")),
			"an unlisted file in an ignored folder stays behind",
		);
		assert.ok(!existsSync(join(child.worktree, "debug.log")), "an unlisted ignored file stays behind");
		assert.ok(!existsSync(join(child.worktree, "node_modules/unlisted")), "an unlisted ignored folder stays behind");
		assert.equal(
			readFileSync(join(child.worktree, "settings.json"), "utf8"),
			"tracked\n",
			"a tracked file is not copied",
		);
		assert.ok(
			!existsSync(join(child.worktree, "notes.txt")),
			"an untracked file that is not ignored is not an include",
		);

		const bin = join(child.worktree, "node_modules/.bin/tool");
		assert.ok(lstatSync(bin).isSymbolicLink(), "the .bin entry is a link, not a copy of its target");
		assert.equal(readlinkSync(bin), "../pkg/bin/tool.js");
		assert.ok(lstatSync(join(child.worktree, "node_modules/pkg/bin/tool.js")).isFile());
		// The script must load its library from its copy: change the parent's library first.
		writeFileSync(join(child.parent, "node_modules/pkg/lib/message.js"), 'exports.message = "ran from the parent";\n');
		const run = spawnSync(process.execPath, [bin], { encoding: "utf8" });
		assert.equal(run.status, 0, run.stderr);
		assert.equal(run.stdout, "tool ran from its copy\n");

		assert.deepEqual(untrackedEntries(child.worktree), [], "every copy stays ignored in the child");
	});

	void it("fails naming a copied link that resolves into the parent checkout", async (t) => {
		const cases: Array<{ name: string; prepare: (parent: string, outer: string) => void }> = [
			{
				name: "relative",
				// From the child's links/ folder, ../../../../repo is the parent checkout.
				prepare: (parent) => link(parent, "links/escape", "../../../../repo/a.txt"),
			},
			{
				name: "absolute",
				prepare: (parent) => link(parent, "links/escape", join(parent, "a.txt")),
			},
			{
				name: "dangling",
				prepare: (parent) => link(parent, "links/escape", join(parent, "missing", "file.txt")),
			},
			{
				name: "relative dangling",
				prepare: (parent) => link(parent, "links/escape", "../../../../repo/missing.txt"),
			},
			{
				name: "chained through a link outside both checkouts",
				prepare: (parent, outer) => {
					link(outer, "hops/hop", join(parent, "a.txt"));
					link(parent, "links/escape", join(outer, "hops", "hop"));
				},
			},
			{
				name: "dangling below a linked folder that points at the parent",
				prepare: (parent, outer) => {
					link(outer, "alias", parent);
					link(parent, "links/escape", join(outer, "alias", "not-there.txt"));
				},
			},
		];

		for (const { name, prepare } of cases) {
			// Subtests run one at a time on purpose: each builds its own repository and worktree.
			// oxlint-disable-next-line no-await-in-loop
			await t.test(name, async () => {
				const child = createChild(
					{ ".gitignore": "links/\n", ".worktreeinclude": "links/\n", "a.txt": "a\n" },
					prepare,
				);

				await assert.rejects(copyIncludes(child), (error: Error) =>
					assertIncludeError(error, "include-link-escapes", [join(child.worktree, "links", "escape")]),
				);
			});
		}
	});

	void it("keeps links that resolve inside the child worktree or outside every protected root", async () => {
		const child = createChild(
			{ ".gitignore": "links/\n", ".worktreeinclude": "links/\n", "a.txt": "a\n" },
			(parent, outer) => {
				writeFile(outer, "elsewhere/tool.txt", "outside\n");
				link(parent, "links/inside", "../a.txt");
				link(parent, "links/outside", join(outer, "elsewhere", "tool.txt"));
				link(parent, "links/dangling-outside", join(outer, "nowhere", "x"));
			},
		);

		const copied = await copyIncludes(child);

		assert.deepEqual(copied.toSorted(), ["links/dangling-outside", "links/inside", "links/outside"]);
		assert.equal(
			readFileSync(join(child.worktree, "links/inside"), "utf8"),
			"a\n",
			"the link reads the child's own file",
		);
	});

	void it("fails naming a copied link that loops", async () => {
		const child = createChild(
			{ ".gitignore": "links/\n", ".worktreeinclude": "links/\n", "a.txt": "a\n" },
			(parent) => {
				link(parent, "links/first", "second");
				link(parent, "links/second", "first");
			},
		);

		await assert.rejects(copyIncludes(child), (error: Error) =>
			assertIncludeError(error, "include-link-escapes", [join(child.worktree, "links", "first"), "loop"]),
		);
	});

	void it("does not copy a nested repository inside a listed folder", async () => {
		const child = createChild(
			{ ".gitignore": "vendor/\n", ".worktreeinclude": "vendor/\n", "a.txt": "a\n" },
			(parent) => {
				writeFile(parent, "vendor/config.json", "{}\n");
				writeFile(parent, "vendor/tool/README", "a repository of its own\n");
				gitOut(join(parent, "vendor", "tool"), ["init", "--quiet", "--initial-branch=main"]);
			},
		);

		const copied = await copyIncludes(child);

		assert.deepEqual(copied, ["vendor/config.json"]);
		assert.ok(!existsSync(join(child.worktree, "vendor", "tool")), "the nested repository stays behind");
	});

	void it("fails naming a destination folder that is a link or a file, and writes nothing", async (t) => {
		const cases: Array<{ name: string; occupy: (child: ChildFixture) => void }> = [
			{
				name: "a tracked link to the parent checkout",
				occupy: (child) => {
					symlinkSync(join(child.parent, "shared"), join(child.worktree, "deps"));
					gitOut(child.worktree, ["add", "deps"]);
					gitOut(child.worktree, ["commit", "--quiet", "--no-gpg-sign", "-m", "track the deps link"]);
				},
			},
			{
				name: "a file",
				occupy: (child) => writeFileSync(join(child.worktree, "deps"), "not a folder\n"),
			},
			{
				name: "an existing entry at the destination",
				occupy: (child) => {
					mkdirSync(join(child.worktree, "deps"));
					writeFileSync(join(child.worktree, "deps", "config.json"), "the child's own\n");
				},
			},
		];

		for (const { name, occupy } of cases) {
			// Subtests run one at a time on purpose: each builds its own repository and worktree.
			// oxlint-disable-next-line no-await-in-loop
			await t.test(name, async () => {
				const child = createChild(
					{ ".gitignore": "deps/\n.env\n", ".worktreeinclude": "deps/\n.env\n", "a.txt": "a\n" },
					(parent) => {
						mkdirSync(join(parent, "shared"));
						writeFile(parent, ".env", "TOKEN=1\n");
						writeFile(parent, "deps/config.json", "{}\n");
					},
				);

				occupy(child);

				await assert.rejects(copyIncludes(child), (error: Error) =>
					assertIncludeError(error, "include-destination-conflict", [join(child.worktree, "deps")]),
				);
				assert.deepEqual(readdirSync(join(child.parent, "shared")), [], "nothing lands in the parent checkout");
				assert.ok(!existsSync(join(child.worktree, ".env")), "no entry is copied when any destination conflicts");
			});
		}
	});

	void it("fails naming an unreadable listed file", async () => {
		const child = createChild({ ".gitignore": "*.env\n", ".worktreeinclude": "*.env\n", "a.txt": "a\n" }, (parent) => {
			writeFile(parent, "locked.env", "secret\n", 0o000);
		});

		await assert.rejects(copyIncludes(child), (error: Error) =>
			assertIncludeError(error, "include-unreadable", [join(child.parent, "locked.env")]),
		);
	});

	void it("fails naming a copied entry that the child worktree would track", async () => {
		// The parent's .gitignore ignores itself, so the launch snapshot does not carry it and
		// the child has no rule that ignores the copy.
		const child = createChild({ "a.txt": "a\n" }, (parent) => {
			writeFile(parent, ".gitignore", ".gitignore\n.worktreeinclude\nsecret.env\n");
			writeFile(parent, ".worktreeinclude", "secret.env\n");
			writeFile(parent, "secret.env", "s\n");
		});

		await assert.rejects(copyIncludes(child), (error: Error) =>
			assertIncludeError(error, "include-untracked", ["secret.env", child.worktree]),
		);
	});
});
