import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import { watchSubagentWithRuntime } from "../../src/runtime/interactive-watch.ts";
import { routeSubagentOutcome } from "../../src/runtime/result-router.ts";
import { watchBackgroundSubagent, watchSubagent } from "../../src/runtime/wiring.ts";
import { finishWorktreeRun } from "../../src/runtime/worktree-run-end.ts";
import { readWorktreeSidecar } from "../../src/session/worktree-sidecar.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { readRecord, writeChildIdentity } from "../../src/worktree/record.ts";
import { gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, join } from "../support/index.ts";
import { adoptFixtureGroup, killFixtureGroups, reapedIdentity } from "../support/process-fixtures.ts";
import {
	assertNoChildWorktreeLeft,
	type Fixture,
	registeredWorktrees,
	useFakeTmux,
} from "../support/worktree-launch.ts";
import {
	CHANGE_FILES,
	childExited,
	exitedResult,
	launchBackground,
	launchInteractive,
	startWriter,
	useFakePi,
	worktreeOf,
} from "../support/worktree-run-end.ts";
import { recordingParent } from "./parent-messages.ts";

/**
 * Ticket 06: when a worktree child's run ends, the parent proves the child
 * stopped (decision 7), captures its worktree and appends the handoff block
 * (decisions 4, 9), and releases the claim (decision 6). An unproven stop
 * captures nothing and keeps the folder, and the outcome names the folder and
 * says why.
 */

/** Route the outcome to a fresh parent with steer delivery on; returns what the parent read. */
function routedText(running: RunningSubagent, result: SubagentResult): string {
	const parent = recordingParent();

	routeSubagentOutcome({ pi: parent.pi, running, result, formatElapsed: String, updateWidget: () => {} });
	assert.equal(parent.sent.length, 1, "the parent receives one message");

	return parent.sent[0].content;
}

/**
 * The handed-back run: folder removed, branch at the capture, record
 * captured, claim released. The routed report carries the handoff, and the
 * sidecar counts it as delivered only once the parent received it.
 */
async function assertHandedBack(fixture: Fixture, running: RunningSubagent, result: SubagentResult): Promise<void> {
	const { record, recordsFolder } = worktreeOf(running);
	const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);

	assert.ok(!existsSync(record.worktreePath), "the folder is removed");
	assert.equal(registeredWorktrees(fixture.repo).length, 1, "the registration is gone");
	assert.equal(gitOut(fixture.repo, ["show", `${record.branch}:top.txt`]), "changed\n", "the branch holds the work");
	assert.deepEqual(
		readWorktreeSidecar(running.sessionFile),
		{ lastCaptureCommit: tip, handoffWithChangesDelivered: false },
		"nothing counts as delivered before the parent received it",
	);
	const text = routedText(running, result);
	assert.match(text, /## Worktree handoff/);
	assert.match(text, /Changes from the launch snapshot to the capture commit:/);
	assert.ok(text.includes(`Capture commit: \`${tip}\``), text);
	assert.match(text, /top\.txt/);
	assert.match(text, /added\.txt/);
	assert.deepEqual(
		readWorktreeSidecar(running.sessionFile),
		{ lastCaptureCommit: tip, handoffWithChangesDelivered: true },
		"the steer delivered a handoff with changes",
	);
	const stored = await readRecord(recordsFolder);
	assert.equal(stored.state, "captured");
	assert.equal(stored.lastCaptureCommit, tip);
	assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	assert.equal(readFileSync(join(fixture.repo, "top.txt"), "utf8"), "top\n", "the parent checkout is never written");
}

/** The folder stays with nothing captured, the record says stopping, the claim is released, and the outcome names the folder and the reason. */
async function assertKeptUncaptured(
	fixture: Fixture,
	running: RunningSubagent,
	result: SubagentResult,
	reason: RegExp,
): Promise<void> {
	const { record, recordsFolder } = worktreeOf(running);
	const text = routedText(running, result);

	assert.ok(text.includes(`The child worktree ${record.worktreePath} was kept`), text);
	assert.match(text, /nothing was captured, because the child is not proven stopped/);
	assert.match(text, reason);
	assert.ok(existsSync(record.worktreePath), "the folder stays");
	assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "nothing was captured");
	assert.equal((await readRecord(recordsFolder)).state, "stopping");
	assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released for the sweep");
	assert.equal(readWorktreeSidecar(running.sessionFile), null, "no capture, no sidecar");
}

void describe("the end of a worktree child's run", () => {
	isolateGitForSuite();
	afterEach(() => killFixtureGroups());

	void it("delivers a background child's report with the handoff block, removes the folder, and keeps the branch", async () => {
		const fixture = startWriter("background");
		useFakePi(CHANGE_FILES);
		const running = await launchBackground(fixture);

		const result = await watchBackgroundSubagent(running);

		await assertHandedBack(fixture, running, result);
	});

	void it("delivers an interactive child's report with the handoff block, removes the folder, and keeps the branch", async () => {
		const fixture = startWriter("interactive");
		useFakeTmux(fixture, true);
		useFakePi(CHANGE_FILES);
		const running = await launchInteractive(fixture);
		// The child records its identity in session_start (ticket 08); this one has stopped.
		await writeChildIdentity(worktreeOf(running).recordsFolder, await reapedIdentity());

		const result = await watchSubagent(running);

		await assertHandedBack(fixture, running, result);
	});

	void it('delivers "no changes" for a child that changed nothing and leaves no folder, branch, or records', async () => {
		const fixture = startWriter("background");
		useFakePi("exit 0");
		const running = await launchBackground(fixture);

		const result = await watchBackgroundSubagent(running);

		const text = routedText(running, result);
		assert.match(text, /No changes: this run changed nothing since the launch snapshot/);
		assert.match(text, /its worktree, its branch .* and its records were removed/);
		assertNoChildWorktreeLeft(fixture);
		assert.equal(readWorktreeSidecar(running.sessionFile)?.handoffWithChangesDelivered, false);
	});

	void it("keeps the folder and the branch when the capture cannot remove the folder, even without changes", async () => {
		const fixture = startWriter("background");
		// A nested repository is never saved by the branch, so removal would delete it (decision 8).
		useFakePi("git init --quiet nested");
		const running = await launchBackground(fixture);

		const result = await watchBackgroundSubagent(running);

		const { record, recordsFolder } = worktreeOf(running);
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);
		const text = routedText(running, result);
		assert.match(text, /No changes: this run changed nothing since the launch snapshot/);
		assert.ok(text.includes(`The child worktree ${record.worktreePath} was kept`), text);
		assert.match(text, /shows entries the capture did not save: \?\? nested\//);
		assert.ok(existsSync(join(record.worktreePath, "nested", ".git")), "the folder and its nested repository stay");
		assert.ok(text.includes(`Capture commit: \`${tip}\``), "the handoff names the capture on the child branch");
		const stored = await readRecord(recordsFolder);
		assert.equal(stored.state, "stopped", "the sweep may capture it again later");
		assert.equal(stored.lastCaptureCommit, tip);
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	});

	void it("keeps the folder of an unconfirmed kill and says so", async () => {
		const fixture = startWriter("background");
		useFakePi(CHANGE_FILES);
		const running = await launchBackground(fixture);
		await childExited(running);

		const result = await finishWorktreeRun(running, exitedResult(running, { timeoutKillFailed: true }));

		await assertKeptUncaptured(fixture, running, result, /could not confirm that its kill stopped the child/);
	});

	void it("keeps the folder of a child whose pane could not be closed and says so", async () => {
		const fixture = startWriter("interactive");
		useFakeTmux(fixture, true);
		useFakePi(CHANGE_FILES);
		const running = await launchInteractive(fixture);
		await writeChildIdentity(worktreeOf(running).recordsFolder, await reapedIdentity());

		const watched = await watchSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile: () => {},
				closeRunningSurface: () => Promise.reject(new Error("pane busy")),
				pollForExit: () => Promise.resolve({ reason: "sentinel", exitCode: 0 }),
			},
			new AbortController().signal,
		);

		const result = await finishWorktreeRun(running, watched);

		await assertKeptUncaptured(fixture, running, result, /closing its pane %42 failed: pane busy/);
	});

	void it("keeps the folder of a child whose process group still has a member and says so", async () => {
		const fixture = startWriter("background");
		useFakePi(`${CHANGE_FILES}\nsleep 30 >/dev/null 2>&1 &`);
		const running = await launchBackground(fixture);
		const pid = running.childProcess?.pid;
		assert.ok(pid);
		adoptFixtureGroup(pid);

		const watched = await watchBackgroundSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile: () => {}, terminateBackgroundChildProcess: () => {} },
			new AbortController().signal,
		);

		const result = await finishWorktreeRun(running, watched, { proofGraceMs: 300 });

		await assertKeptUncaptured(
			fixture,
			running,
			result,
			new RegExp(`still runs or cannot be proven gone \\(PID ${pid} / process group ${pid}\\)`),
		);
	});

	void it("keeps the folder of an interactive child that never recorded its identity and says no proof exists", async () => {
		const fixture = startWriter("interactive");
		useFakeTmux(fixture, true);
		useFakePi(CHANGE_FILES);
		const running = await launchInteractive(fixture);

		const result = await finishWorktreeRun(running, exitedResult(running));

		await assertKeptUncaptured(
			fixture,
			running,
			result,
			/child\.json is missing\) and the parent did not spawn it, so no proof of stop exists/,
		);
	});
});
