import fs, { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { describe, it, mock } from "node:test";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { type InteractiveLaunchRuntime, launchInteractiveSubagent } from "../../src/launch/interactive.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, join, writeExecutable } from "../support/index.ts";
import {
	assertNoChildWorktreeLeft,
	coordinate,
	type Fixture,
	launchContext,
	params,
	projectAgents,
	registeredWorktrees,
	startFixture,
	writeAgent,
} from "../support/worktree-launch.ts";
import { assertChildWorktreeError } from "../support/worktree-records.ts";

/**
 * Who owns a child worktree while its launch is still provisional (ticket 05,
 * AC 6): a launch that fails before its child starts removes what it created
 * and ends its claim; what Git refuses to remove stays, locked and recorded,
 * and only the claim is given up.
 */

/** An executable post-checkout hook, which `git worktree add` runs in the new checkout. */
function installPostCheckoutHook(fixture: Fixture, body: string): void {
	const hooks = join(fixture.outer, "hooks");
	mkdirSync(hooks, { recursive: true });
	writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	gitOut(fixture.repo, ["config", "core.hooksPath", hooks]);
}

/** The one records folder a launch made under `<common dir>/pi-subagents`. */
function onlyRecordsFolder(fixture: Fixture): string {
	const recordsRoot = join(fixture.repo, ".git", "pi-subagents");
	const folders = readdirSync(recordsRoot);
	assert.equal(folders.length, 1, `one records folder: ${folders.join(", ")}`);

	return join(recordsRoot, folders[0]);
}

/** A checkout Git refused to remove stays locked with its branch and record; the launch no longer holds its claim. */
async function assertKeptWithoutClaim(fixture: Fixture): Promise<void> {
	const records = onlyRecordsFolder(fixture);
	const record = await readRecord(records);
	const porcelain = gitOut(fixture.repo, ["worktree", "list", "--porcelain"]);

	assert.equal(registeredWorktrees(fixture.repo).length, 2, "the refused checkout stays registered");
	assert.ok(porcelain.includes(`worktree ${record.worktreePath}\n`), porcelain);
	assert.match(porcelain, /\nlocked pi-subagents\n/, "and locked");
	assert.ok(existsSync(join(record.worktreePath, "stray.txt")), "its files stay");
	assert.equal(
		gitOut(fixture.repo, ["branch", "--list", "--format=%(refname:short)", record.branch]).trim(),
		record.branch,
		"the branch stays",
	);
	assert.ok(!existsSync(join(records, "claim")), "the claim is released");
}

/**
 * Put a fake tmux first on PATH. It opens pane %42; when `execute` is set it
 * runs the command it is asked to type in a shell, as a pane would.
 */
function useFakeTmux(fixture: Fixture, execute: boolean): void {
	const binDir = join(fixture.outer, "bin");
	mkdirSync(binDir, { recursive: true });
	const run = execute ? 'if [ "$4" = "-l" ]; then sh -c "$5" >/dev/null 2>&1 & fi' : ":";
	writeExecutable(
		binDir,
		"tmux",
		["#!/bin/sh", 'case "$1" in', "  new-window) printf '%%42\\n' ;;", `  send-keys) ${run} ;;`, "esac"].join("\n"),
	);
	process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
	process.env.PI_SUBAGENT_MUX = "tmux";
	process.env.TMUX = "fake-tmux-socket";
}

/** Launch an interactive child of `agent`; `spawnAcknowledgementTimeoutMs` replaces the production wait budget. */
function launchInteractive(fixture: Fixture, agent: string, spawnAcknowledgementTimeoutMs?: number) {
	const runtime: InteractiveLaunchRuntime = { getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 };

	if (spawnAcknowledgementTimeoutMs !== undefined) {
		runtime.getSpawnAcknowledgementTimeoutMs = () => spawnAcknowledgementTimeoutMs;
	}

	return launchInteractiveSubagent(params(agent), launchContext(fixture.repo, fixture.parentSession), runtime);
}

/** The pane launcher's acknowledgement markers next to the done sentinel. */
const SPAWN_MARKER = /\.(spawned|spawn-failed)$/;

function accessDenied(operation: string, path: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`EACCES: permission denied, ${operation} '${path}'`), { code: "EACCES" });
}

/**
 * Fail every `fs.<operation>` call on a spawn marker with EACCES while `body`
 * runs; other paths pass through. The parent reads and removes the markers in
 * this process (the pane launcher runs in its own), so only the parent's
 * marker handling sees the failure.
 */
async function withMarkerAccessDenied<T>(operation: "read" | "remove", body: () => Promise<T>): Promise<T> {
	const { readFileSync, rmSync } = fs;

	const denied =
		operation === "remove"
			? mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
					if (SPAWN_MARKER.test(String(path))) throw accessDenied("unlink", String(path));

					rmSync(path, options);
				})
			: mock.method(
					fs,
					"readFileSync",
					(path: fs.PathOrFileDescriptor, options?: Parameters<typeof readFileSync>[1]) => {
						if (SPAWN_MARKER.test(String(path))) throw accessDenied("open", String(path));

						return readFileSync(path, options);
					},
				);

	syncBuiltinESMExports();

	try {
		return await body();
	} finally {
		denied.mock.restore();
		syncBuiltinESMExports();
	}
}

/** The console warnings `body` printed, in order. */
async function collectWarnings<T>(body: () => Promise<T>): Promise<{ value: T; warnings: string[] }> {
	const warn = mock.method(console, "warn", () => {});

	try {
		const value = await body();

		return { value, warnings: warn.mock.calls.map((call) => String(call.arguments[0])) };
	} finally {
		warn.mock.restore();
	}
}

void describe("an interactive worktree launch waits for the pane to start its child", () => {
	isolateGitForSuite();

	void it("removes everything it created when the pane cannot start the child command", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "pane", "worktree: true\nauto-exit: true");
		useFakeTmux(fixture, true);
		process.env.PI_SUBAGENT_PI_COMMAND = join(fixture.outer, "no-such-pi");

		await assert.rejects(launchInteractive(fixture, "pane"), /ENOENT/);

		assertNoChildWorktreeLeft(fixture);
	});

	void it("returns a running child that holds its claim once the pane started it", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "pane", "worktree: true\nauto-exit: true");
		useFakeTmux(fixture, true);
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(fixture.outer, "fake-pi", "#!/bin/sh\nexit 0\n");

		const running = await launchInteractive(fixture, "pane");

		assert.equal(running.executionState, "running");
		assert.ok(running.worktree, "the running child keeps its worktree");
		assert.equal(running.worktree.claim.owner.pid, process.pid, "the parent holds the claim while the child runs");
		assert.ok(existsSync(join(running.worktree.recordsFolder, "claim", "owner.json")));
		assert.deepEqual(await readRecord(running.worktree.recordsFolder), running.worktree.record);
		assert.ok(existsSync(running.worktree.record.worktreePath));
		assert.ok(running.doneSentinelFile);
		assert.ok(!existsSync(`${running.doneSentinelFile}.spawned`), "the parent consumes the acknowledgement");
		await running.worktree.claim.release();
	});

	void it("keeps the started child, its worktree and its claim, and warns, when its acknowledgement cannot be removed", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "pane", "worktree: true\nauto-exit: true");
		useFakeTmux(fixture, true);
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(fixture.outer, "fake-pi", "#!/bin/sh\nexit 0\n");

		const { value: running, warnings } = await collectWarnings(() =>
			withMarkerAccessDenied("remove", () => launchInteractive(fixture, "pane")),
		);

		assert.equal(running.executionState, "running", "a confirmed start stands");
		assert.ok(running.worktree, "the running child keeps its worktree");
		assert.ok(existsSync(join(running.worktree.recordsFolder, "claim", "owner.json")), "the claim is kept");
		assert.ok(existsSync(running.worktree.record.worktreePath), "the worktree is kept");
		assert.equal(registeredWorktrees(fixture.repo).length, 2, "the worktree stays registered");
		assert.ok(
			warnings.some((line) => line.includes("EACCES") && line.includes(`${running.doneSentinelFile}.spawned`)),
			warnings.join("\n"),
		);
		await running.worktree.claim.release();
		fs.rmSync(`${running.doneSentinelFile}.spawned`, { force: true });
	});

	void it("keeps the worktree and its claim, and warns, when the acknowledgement cannot be read", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "pane", "worktree: true\nauto-exit: true");
		useFakeTmux(fixture, true);
		// The launcher writes the spawn-failed marker, but the parent cannot read it: that proves nothing.
		process.env.PI_SUBAGENT_PI_COMMAND = join(fixture.outer, "no-such-pi");

		const { value: running, warnings } = await collectWarnings(() =>
			withMarkerAccessDenied("read", () => launchInteractive(fixture, "pane")),
		);

		assert.equal(running.executionState, "running", "an unconfirmed child is tracked");
		assert.ok(running.worktree);
		assert.ok(existsSync(join(running.worktree.recordsFolder, "claim", "owner.json")), "the claim is kept");
		assert.ok(existsSync(running.worktree.record.worktreePath), "the worktree is kept");
		assert.ok(
			warnings.some(
				(line) =>
					line.includes("could not confirm") &&
					line.includes("EACCES") &&
					line.includes(running.worktree?.record.worktreePath ?? "?"),
			),
			warnings.join("\n"),
		);
		await running.worktree.claim.release();
		fs.rmSync(`${running.doneSentinelFile}.spawn-failed`, { force: true });
	});

	void it("still removes everything when the child never started, even if its failure report cannot be removed", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "pane", "worktree: true\nauto-exit: true");
		useFakeTmux(fixture, true);
		process.env.PI_SUBAGENT_PI_COMMAND = join(fixture.outer, "no-such-pi");

		const { value: rejection, warnings } = await collectWarnings(() =>
			withMarkerAccessDenied("remove", () =>
				launchInteractive(fixture, "pane").then(
					() => undefined,
					(error: Error) => error,
				),
			),
		);

		assert.match(rejection?.message ?? "the launch did not fail", /ENOENT/);
		assertNoChildWorktreeLeft(fixture);
		const failedMarker = warnings.join("\n").match(/cannot remove (\S+\.spawn-failed)/)?.[1];
		assert.ok(failedMarker, warnings.join("\n"));
		fs.rmSync(failedMarker, { force: true });
	});

	void it("keeps the worktree and its claim, and warns, when the pane never acknowledges the child", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "pane", "worktree: true\nauto-exit: true");
		useFakeTmux(fixture, false);
		const warn = mock.method(console, "warn", () => {});

		try {
			const running = await launchInteractive(fixture, "pane", 100);

			assert.equal(running.executionState, "running", "an unconfirmed child may still start; the launch stands");
			assert.ok(running.worktree);
			assert.ok(existsSync(join(running.worktree.recordsFolder, "claim", "owner.json")), "the claim is kept");
			assert.ok(existsSync(running.worktree.record.worktreePath), "the worktree is kept");
			const warnings = warn.mock.calls.map((call) => String(call.arguments[0]));
			assert.ok(
				warnings.some(
					(line) => line.includes("could not confirm") && line.includes(running.worktree?.record.worktreePath ?? "?"),
				),
				warnings.join("\n"),
			);
			await running.worktree.claim.release();
		} finally {
			warn.mock.restore();
		}
	});
});

void describe("a failed worktree launch gives up its claim", () => {
	isolateGitForSuite();

	void it("leaves no records folder or claim when creation fails and is fully rolled back", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "isolated", "mode: background\nworktree: true");
		installPostCheckoutHook(fixture, "exit 19");

		await assert.rejects(coordinate("isolated", fixture.repo, fixture.parentSession));

		assertNoChildWorktreeLeft(fixture);
	});

	void it("keeps the refused checkout, its branch, and its record, but releases the claim, when creation cannot roll back", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "isolated", "mode: background\nworktree: true");
		installPostCheckoutHook(fixture, "echo stray > stray.txt\nexit 19");

		await assert.rejects(coordinate("isolated", fixture.repo, fixture.parentSession), (error: Error) =>
			assertChildWorktreeError(error, "rollback-incomplete", fixture.root),
		);

		await assertKeptWithoutClaim(fixture);
	});

	void it("keeps the refused checkout, its branch, and its record, but releases the claim, when a later launch step fails", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "isolated", "mode: background\nworktree: true");
		// The hook succeeds, so the worktree is created; its untracked file makes Git refuse the discard.
		installPostCheckoutHook(fixture, "echo stray > stray.txt");
		process.env.PI_SUBAGENT_PI_COMMAND = join(fixture.outer, "no-such-pi");

		await assert.rejects(
			launchBackgroundSubagentWithRuntime(params("isolated"), launchContext(fixture.repo, fixture.parentSession), {
				getContextWindow: () => undefined,
			}),
			/ENOENT.*cleaning up the child worktree also failed/s,
		);

		await assertKeptWithoutClaim(fixture);
	});
});
