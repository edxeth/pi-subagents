import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { GitError } from "../../src/worktree/git.ts";
import { renderHandoff, type HandoffInput } from "../../src/worktree/handoff.ts";
import { describeCheckout } from "../../src/worktree/paths.ts";
import { snapshotCheckout } from "../../src/worktree/snapshot.ts";
import { createCommittedRepository, gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";

const BRANCH = "pi-subagents/worker/0123456789ab";

/** Parent settings that change or break a plain `git diff | git apply` (plan section 4). */
const HOSTILE_PARENT_CONFIG = [
	["diff.relative", "true"],
	["diff.context", "0"],
	["diff.submodule", "diff"],
	["apply.whitespace", "fix"],
	["apply.ignoreWhitespace", "change"],
] as const;

interface ChildFixture {
	/** Real path of the parent checkout's top-level folder. */
	parentRoot: string;
	snapshotCommit: string;
	/** The child worktree folder, on `BRANCH` at the launch snapshot. */
	child: string;
}

/** A parent checkout at `root`, its launch snapshot (taken after `beforeLaunch`), and a child worktree on `BRANCH`. */
async function launchChild(
	root: string,
	files: Readonly<Record<string, string>>,
	beforeLaunch: (parent: string) => void = () => {},
): Promise<ChildFixture> {
	createCommittedRepository(root, files);
	beforeLaunch(root);
	const checkout = await describeCheckout(root);
	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });
	const child = join(createTestDir(), "child");
	gitOut(checkout.topLevel, ["worktree", "add", "--quiet", "-b", BRANCH, child, snapshot.commit]);

	return { parentRoot: checkout.topLevel, snapshotCommit: snapshot.commit, child };
}

/** Commit everything in the child worktree (empty commits allowed) and return the capture commit. */
function captureChild(child: string): string {
	gitOut(child, ["add", "-A"]);
	gitOut(child, ["commit", "--quiet", "--no-gpg-sign", "--allow-empty", "-m", "capture"]);

	return gitLine(child, ["rev-parse", "HEAD"]);
}

function firstRun(fixture: ChildFixture, captureCommit: string): HandoffInput {
	return {
		parentRoot: fixture.parentRoot,
		branch: BRANCH,
		snapshotCommit: fixture.snapshotCommit,
		captureCommit,
		previousCaptureCommit: null,
		rescue: null,
		priorHandoffWithChanges: false,
	};
}

/** The integration commands of a block: every line that pipes an anchored `git diff` into `git apply`. */
function commandsIn(text: string): string[] {
	return text.split("\n").filter((line) => /^git -C .* diff .* \| git -C .* apply /.test(line));
}

/** The `<from> <to>` commits of an integration command. */
function rangeOf(command: string): [string, string] {
	const match = /([0-9a-f]{40}) ([0-9a-f]{40}) \| /.exec(command);
	assert.ok(match, `no range in ${command}`);

	return [match[1], match[2]];
}

interface ShellRun {
	status: number | null;
	stderr: string;
}

/** Run a command line exactly as generated, through `bash -c`, from `cwd`. */
function runInBash(command: string, cwd: string): ShellRun {
	const result = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8" });

	if (result.error) throw result.error;

	return { status: result.status, stderr: result.stderr };
}

/** A blob's bytes, read with `git show <commit>:<path>`. */
function blobBytes(repo: string, commit: string, path: string): Buffer {
	const result = spawnSync("git", ["show", `${commit}:${path}`], { cwd: repo });

	if (result.error) throw result.error;

	assert.equal(result.status, 0, `git show ${commit}:${path} failed: ${result.stderr.toString()}`);

	return result.stdout;
}

/** The notes every block carries (decision 4). */
function assertCommonNotes(text: string): void {
	assert.ok(text.includes(`\`${BRANCH}\``), "the block names the child branch");
	assert.match(text, /do not push/i, "the block warns not to push the branch");
	assert.match(text, /uncommitted files from launch/, "the block says why: the parent's uncommitted files");
	assert.ok(text.includes(`git branch -D ${BRANCH}`), "the block names the delete command");
	assert.match(text, /also ends the ability to resume/, "the block says that deleting the branch ends resume");
	assert.match(text, /applies nothing when a hunk conflicts or an added path already exists/);
	assert.match(text, /check `git status`/);
	assert.match(text, /Keep the branch until the integration is verified/);
}

const NUMBERED_LINES = Array.from({ length: 30 }, (_, index) => `line ${index + 1}\n`);

function numbered(changes: Readonly<Record<number, string>>): string {
	return NUMBERED_LINES.map((line, index) => changes[index + 1] ?? line).join("");
}

void describe("worktree handoff", () => {
	isolateGitForSuite();

	void it("generates a command that integrates every kind of change from a subdirectory of a hostile parent (AC 3)", async () => {
		const root = join(createTestDir(), `it's "repo"`);

		const fixture = await launchChild(
			root,
			{
				"src/edit.txt": numbered({}),
				"old.txt": "old\n",
				"rename-me.txt": "a file that moves without changing\n".repeat(8),
				"script.sh": "#!/bin/sh\necho hi\n",
				"ws.txt": "alpha beta\ngamma\n",
				"bin/data.bin": "\u0000\u0001binary\u0000\u00ff\n",
				"sub/inside.txt": "inside\n",
				"other.txt": numbered({}),
			},
			(parent) => {
				for (const [key, value] of HOSTILE_PARENT_CONFIG) gitOut(parent, ["config", key, value]);
				// Uncommitted at launch, so the snapshot carries it.
				writeFileSync(join(parent, "sub", "inside.txt"), "inside, edited before launch\n");
				writeFileSync(join(parent, "untracked-at-launch.txt"), "untracked\n");
			},
		);

		const { child, parentRoot } = fixture;

		writeFileSync(join(child, "src", "edit.txt"), numbered({ 20: "line 20, changed by the child\n" }));
		mkdirSync(join(child, "docs"));
		writeFileSync(join(child, "docs", "new.md"), "a new doc\n");
		rmSync(join(child, "old.txt"));
		mkdirSync(join(child, "lib"));
		renameSync(join(child, "rename-me.txt"), join(child, "lib", "renamed.txt"));
		chmodSync(join(child, "script.sh"), 0o755);
		writeFileSync(join(child, "ws.txt"), "alpha  beta\ngamma \t\ntrailing spaces   \n");
		writeFileSync(join(child, "bin", "data.bin"), Buffer.from([0, 1, 2, 0, 255, 254, 0, 10]));
		writeFileSync(join(child, "bin", "new.bin"), Buffer.from([0, 0, 0, 7, 0, 200]));
		writeFileSync(join(child, "sub", "inside.txt"), "inside, edited by the child\n");
		const capture = captureChild(child);

		// The parent keeps working after launch: outside the patch context of a touched file, and in another file.
		writeFileSync(join(parentRoot, "src", "edit.txt"), numbered({ 2: "line 2, edited by the parent\n" }));
		writeFileSync(join(parentRoot, "other.txt"), numbered({ 5: "line 5, edited by the parent\n" }));

		const handoff = await renderHandoff(firstRun(fixture, capture));

		assert.equal(handoff.hasChanges, true);
		assert.equal(handoff.mayDeleteBranch, false, "a handoff with changes keeps the branch");
		assert.ok(handoff.text.includes(fixture.snapshotCommit), "the block names the launch snapshot");
		assert.ok(handoff.text.includes(capture), "the block names the capture commit");
		assert.match(handoff.text, / src\/edit\.txt +\| +2 \+-/, "the block carries a diffstat");
		// Nine changes: a rename counts once.
		assert.match(handoff.text, /9 files changed/);
		assertCommonNotes(handoff.text);
		const commands = commandsIn(handoff.text);
		assert.equal(commands.length, 1);
		assert.deepEqual(rangeOf(commands[0]), [fixture.snapshotCommit, capture]);
		assert.ok(
			commands[0].startsWith(`git -C '${parentRoot.replaceAll("'", "'\\''")}' diff `),
			"the root is single-quoted, with its single quote written as '\\''",
		);
		assert.ok(commands[0].includes(`/it'\\''s "repo"' `), "the quote and the double quotes survive in the root");

		const run = runInBash(commands[0], join(parentRoot, "sub"));

		assert.equal(run.status, 0, `the command failed: ${run.stderr}`);

		const expectedPaths = [
			"bin/data.bin",
			"bin/new.bin",
			"docs/new.md",
			"lib/renamed.txt",
			"script.sh",
			"sub/inside.txt",
			"ws.txt",
		];

		for (const path of expectedPaths) {
			assert.ok(
				readFileSync(join(parentRoot, path)).equals(blobBytes(parentRoot, capture, path)),
				`${path} matches the capture`,
			);
		}

		assert.ok(!existsSync(join(parentRoot, "old.txt")), "the deleted file is gone");
		assert.ok(!existsSync(join(parentRoot, "rename-me.txt")), "the renamed file left its old path");
		assert.equal(statSync(join(parentRoot, "script.sh")).mode & 0o111, 0o111, "the mode change applied");
		assert.equal(
			readFileSync(join(parentRoot, "src", "edit.txt"), "utf8"),
			numbered({ 2: "line 2, edited by the parent\n", 20: "line 20, changed by the child\n" }),
			"the child's change landed and the parent's change outside the patch context stayed",
		);
		assert.equal(
			readFileSync(join(parentRoot, "other.txt"), "utf8"),
			numbered({ 5: "line 5, edited by the parent\n" }),
			"the parent's change in another file stayed",
		);
		assert.equal(readFileSync(join(parentRoot, "untracked-at-launch.txt"), "utf8"), "untracked\n");
	});

	void it("applies nothing when a hunk conflicts, also when the conflict is whitespace only", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a b\n", "b.txt": "b\n" }, (parent) => {
			for (const [key, value] of HOSTILE_PARENT_CONFIG) gitOut(parent, ["config", key, value]);
		});

		writeFileSync(join(fixture.child, "a.txt"), "changed by the child\n");
		writeFileSync(join(fixture.child, "b.txt"), "b, changed by the child\n");
		const capture = captureChild(fixture.child);
		// After launch the parent changes only whitespace in the line the child replaced.
		writeFileSync(join(fixture.parentRoot, "a.txt"), "a  b\n");

		const [command] = commandsIn((await renderHandoff(firstRun(fixture, capture))).text);
		const run = runInBash(command, fixture.parentRoot);

		assert.notEqual(run.status, 0, "apply.ignoreWhitespace=change must not let the hunk match");
		assert.match(run.stderr, /patch failed: a\.txt/);
		assert.equal(readFileSync(join(fixture.parentRoot, "a.txt"), "utf8"), "a  b\n", "the parent's edit survives");
		assert.equal(readFileSync(join(fixture.parentRoot, "b.txt"), "utf8"), "b\n", "nothing else was applied either");
	});

	void it("quotes a root with dollar signs, backticks, backslashes, and adjacent single quotes for the shell", async () => {
		const root = join(createTestDir(), "q '' $HOME `false` \\n \"x\"");
		const fixture = await launchChild(root, { "a.txt": "a\n" });
		writeFileSync(join(fixture.child, "a.txt"), "a, changed\n");
		const capture = captureChild(fixture.child);

		const handoff = await renderHandoff(firstRun(fixture, capture));
		const [command] = commandsIn(handoff.text);

		assert.ok(command.includes(`q '\\'''\\'' $HOME \`false\` \\n "x"' `), command);
		const run = runInBash(command, fixture.parentRoot);
		assert.equal(run.status, 0, run.stderr);
		assert.equal(readFileSync(join(fixture.parentRoot, "a.txt"), "utf8"), "a, changed\n");
	});

	void it("reports no changes, no command, and allows deleting the branch when a first run changed nothing (AC 4)", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n" }, (parent) => {
			writeFileSync(join(parent, "uncommitted.txt"), "in the snapshot\n");
		});

		const capture = captureChild(fixture.child);

		const handoff = await renderHandoff(firstRun(fixture, capture));

		assert.equal(handoff.hasChanges, false);
		assert.equal(handoff.mayDeleteBranch, true);
		assert.match(handoff.text, /no changes/i);
		assert.deepEqual(commandsIn(handoff.text), []);
		assert.ok(!handoff.text.includes("| git -C"), "no integration command at all");
		assertCommonNotes(handoff.text);
	});

	void it("reports both ranges of a resumed run, each with its own command", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n", "b.txt": "b\n" });
		writeFileSync(join(fixture.child, "a.txt"), "a, first run\n");
		const first = captureChild(fixture.child);
		writeFileSync(join(fixture.child, "b.txt"), "b, second run\n");
		const second = captureChild(fixture.child);

		const handoff = await renderHandoff({
			...firstRun(fixture, second),
			previousCaptureCommit: first,
			priorHandoffWithChanges: true,
		});

		assert.equal(handoff.hasChanges, true);
		assert.equal(handoff.mayDeleteBranch, false);
		assert.ok(handoff.text.includes(first), "the block names the previous capture");
		const ranges = commandsIn(handoff.text).map(rangeOf);
		assert.deepEqual(ranges, [
			[fixture.snapshotCommit, second],
			[first, second],
		]);
		assertCommonNotes(handoff.text);
	});

	void it("reports the own range of a resumed run that reverted work already handed back, and keeps the branch (AC 4)", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n" });
		writeFileSync(join(fixture.child, "a.txt"), "a, first run\n");
		const first = captureChild(fixture.child);
		const firstHandoff = await renderHandoff(firstRun(fixture, first));
		writeFileSync(join(fixture.child, "a.txt"), "a\n");
		const second = captureChild(fixture.child);

		const handoff = await renderHandoff({
			...firstRun(fixture, second),
			previousCaptureCommit: first,
			priorHandoffWithChanges: true,
		});

		assert.equal(handoff.hasChanges, true, "the own range is not empty");
		assert.equal(handoff.mayDeleteBranch, false);
		assert.match(handoff.text, /no changes since the launch snapshot/i, "the whole range is reported as empty");
		const commands = commandsIn(handoff.text);
		assert.deepEqual(commands.map(rangeOf), [[first, second]], "only the own range has a command");
		assertCommonNotes(handoff.text);

		// A parent that integrated the first run returns to the snapshot content with the own-range command.
		const [firstCommand] = commandsIn(firstHandoff.text);
		assert.equal(runInBash(firstCommand, fixture.parentRoot).status, 0);
		assert.equal(readFileSync(join(fixture.parentRoot, "a.txt"), "utf8"), "a, first run\n");
		const revert = runInBash(commands[0], fixture.parentRoot);
		assert.equal(revert.status, 0, revert.stderr);
		assert.equal(readFileSync(join(fixture.parentRoot, "a.txt"), "utf8"), "a\n");
	});

	void it("keeps the branch when a resumed run changed nothing after an earlier handoff with changes (AC 4)", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n" });
		writeFileSync(join(fixture.child, "a.txt"), "a, first run\n");
		const first = captureChild(fixture.child);
		const second = captureChild(fixture.child);

		const handoff = await renderHandoff({
			...firstRun(fixture, second),
			previousCaptureCommit: first,
			priorHandoffWithChanges: true,
		});

		assert.equal(handoff.hasChanges, false);
		assert.equal(handoff.mayDeleteBranch, false, "an earlier handoff delivered changes");
		assert.match(handoff.text, /no changes in this run/i);
		assert.deepEqual(
			commandsIn(handoff.text).map(rangeOf),
			[[fixture.snapshotCommit, second]],
			"decision 4: the whole range is still reported, with its command; the empty own range has none",
		);
		assert.match(handoff.text, / a\.txt +\| +2 \+-/, "the whole range carries its diffstat");
		assertCommonNotes(handoff.text);
	});

	void it("integrates the earlier runs' work with the whole-range command of a no-change resumed run", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), {
			"a.txt": "a\n",
			"bin/data.bin": "\u0000old\u0000\n",
		});

		writeFileSync(join(fixture.child, "a.txt"), "a, first run\n");
		writeFileSync(join(fixture.child, "bin", "data.bin"), Buffer.from([0, 9, 0, 255, 10]));
		writeFileSync(join(fixture.child, "added.txt"), "added in the first run\n");
		const first = captureChild(fixture.child);
		const second = captureChild(fixture.child);

		const handoff = await renderHandoff({
			...firstRun(fixture, second),
			previousCaptureCommit: first,
			priorHandoffWithChanges: true,
		});

		const commands = commandsIn(handoff.text);

		assert.deepEqual(
			commands.map(rangeOf),
			[[fixture.snapshotCommit, second]],
			"the block has the whole-range command",
		);
		const [command] = commands;
		// The parent never ran the first run's command.
		const run = runInBash(command, fixture.parentRoot);

		assert.equal(run.status, 0, run.stderr);

		for (const path of ["a.txt", "bin/data.bin", "added.txt"]) {
			assert.ok(
				readFileSync(join(fixture.parentRoot, path)).equals(blobBytes(fixture.parentRoot, second, path)),
				`${path} matches the capture`,
			);
		}
	});

	void it("gives no command when neither range of a resumed run has changes", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n" });
		const first = captureChild(fixture.child);
		const second = captureChild(fixture.child);

		const handoff = await renderHandoff({ ...firstRun(fixture, second), previousCaptureCommit: first });

		assert.equal(handoff.hasChanges, false);
		assert.equal(handoff.mayDeleteBranch, true, "no handoff with changes was ever delivered");
		assert.match(handoff.text, /no changes in this run/i);
		assert.match(handoff.text, /no changes since the launch snapshot/i);
		assert.deepEqual(commandsIn(handoff.text), []);
		assertCommonNotes(handoff.text);
	});

	void it("gives a rescue block without a command that names the rescue branch, the kept folder, and the next own range", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n" });
		writeFileSync(join(fixture.child, "a.txt"), "a, first run\n");
		const first = captureChild(fixture.child);
		gitOut(fixture.child, ["checkout", "--quiet", "--detach"]);
		writeFileSync(join(fixture.child, "a.txt"), "a, on a detached HEAD\n");
		const rescueCommit = captureChild(fixture.child);
		const rescueBranch = `${BRANCH}-rescue-1`;
		gitOut(fixture.child, ["branch", rescueBranch, rescueCommit]);

		const handoff = await renderHandoff({
			...firstRun(fixture, rescueCommit),
			previousCaptureCommit: first,
			priorHandoffWithChanges: true,
			rescue: { branch: rescueBranch, keptFolder: fixture.child },
		});

		assert.equal(handoff.hasChanges, true);
		assert.equal(handoff.mayDeleteBranch, false);
		assert.deepEqual(commandsIn(handoff.text), []);
		assert.ok(!handoff.text.includes("| git -C"), "no integration command at all");
		assert.ok(handoff.text.includes(`\`${rescueBranch}\``), "the block names the rescue branch");
		assert.ok(handoff.text.includes(fixture.child), "the block names the kept folder");
		assert.match(handoff.text, /left its branch/);
		assert.ok(handoff.text.includes(rescueCommit), "the block names the rescue commit");
		assert.match(
			handoff.text,
			new RegExp(
				`next run's own range starts at the last capture on the child branch \\(\`${first}\`\\), not at the rescue commit`,
			),
		);
		assertCommonNotes(handoff.text);
	});

	void it("starts the next own range of a first-run rescue at the launch snapshot", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n" });
		gitOut(fixture.child, ["checkout", "--quiet", "--detach"]);
		writeFileSync(join(fixture.child, "a.txt"), "a, on a detached HEAD\n");
		const rescueCommit = captureChild(fixture.child);

		const handoff = await renderHandoff({
			...firstRun(fixture, rescueCommit),
			rescue: { branch: `${BRANCH}-rescue-1`, keptFolder: fixture.child },
		});

		assert.deepEqual(commandsIn(handoff.text), []);
		assert.match(
			handoff.text,
			new RegExp(
				`next run's own range starts at the last capture on the child branch \\(\`${fixture.snapshotCommit}\`, the launch snapshot\\)`,
			),
		);
		assertCommonNotes(handoff.text);
	});

	void it("refuses a commit that is not a full object id, before any of it reaches the command text", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n" });

		await assert.rejects(renderHandoff(firstRun(fixture, "HEAD; rm -rf ~")), /capture commit .*HEAD; rm -rf ~/);
	});

	void it("fails with the Git command, the folder, and Git's message when a commit is missing", async () => {
		const fixture = await launchChild(join(createTestDir(), "repo"), { "a.txt": "a\n" });
		const missing = "0".repeat(40);

		await assert.rejects(renderHandoff(firstRun(fixture, missing)), (error: Error) => {
			assert.ok(error instanceof GitError);
			assert.equal(error.cwd, fixture.parentRoot);
			assert.equal(error.status, 128);
			assert.ok(error.message.includes(`git diff --quiet`), error.message);
			assert.ok(error.message.includes(missing), error.message);
			assert.ok(error.message.includes(`failed (exit 128) in ${fixture.parentRoot}`), error.message);

			return true;
		});
	});
});
