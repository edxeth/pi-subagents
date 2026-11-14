import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import {
	shutdownSubagentsForParentExitWithRuntime,
	terminateBackgroundChildProcess,
} from "../../src/runtime/shutdown.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
import {
	launchBackgroundSubagent,
	shutdownSubagentsForTest,
	watchBackgroundSubagent,
} from "../../src/runtime/wiring.ts";
import { handOverWorktreeRun, limitWorktreeRunEnd, watchWorktreeRun } from "../../src/runtime/worktree-run-end.ts";
import { readWorktreeSidecar } from "../../src/session/worktree-sidecar.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { acquireClaim, readRecord, writeChildIdentity, writeRecord } from "../../src/worktree/record.ts";
import { gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join, resetSubagentStateForTest, writeExecutable } from "../support/index.ts";
import { adoptFixtureGroup, killFixtureGroups, reapedIdentity } from "../support/process-fixtures.ts";
import {
	type Fixture,
	launchContext,
	params,
	projectAgents,
	startFixture,
	useFakeHerdrCoreTerminal,
	writeAgent,
} from "../support/worktree-launch.ts";
import {
	CHANGE_FILES,
	childExited,
	deferred,
	exitedResult,
	holdRecordWrite,
	launchInteractive,
	runEndNote,
	startWriter,
	useFakePi,
	worktreeOf,
} from "../support/worktree-run-end.ts";
import { readOwnerFile } from "../support/worktree-records.ts";

/**
 * Parent exit with a worktree child: with `parent-close-policy:
 * terminate`, a worktree child stopped by the parent's exit is captured within
 * the shutdown budget when its stop is proven; a child that is not proven
 * stopped by then is left for the leftover sweep: nothing is captured, the
 * record says `stopping`, and the claim is released.
 */

async function launchWatched(fixture: Fixture, body: string): Promise<RunningSubagent> {
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(createTestDir(), "fake-pi", `#!/bin/sh\n${body}\n`);
	const running = await launchBackgroundSubagent(params("writer"), launchContext(fixture.repo, fixture.parentSession));
	const controller = new AbortController();
	running.abortController = controller;
	running.completionPromise = watchBackgroundSubagent(running, controller.signal);

	return running;
}

async function changedFileWritten(running: RunningSubagent): Promise<void> {
	const file = join(running.worktree?.record.worktreePath ?? "", "top.txt");

	for (let attempt = 0; attempt < 200; attempt++) {
		if (existsSync(file) && readFileSync(file, "utf8") === "changed\n") return;

		// oxlint-disable-next-line no-await-in-loop -- poll: each read follows the previous delay.
		await new Promise((resolve) => setTimeout(resolve, 25));
	}

	throw new Error(`the child did not write ${file}`);
}

const CHANGE = "printf 'changed\\n' > top.txt";

/** Launch `writer` registered as running, after its fake pi changed files and exited. */
async function launchExited(fixture: Fixture): Promise<RunningSubagent> {
	useFakePi(CHANGE_FILES);
	const running = await launchBackgroundSubagent(params("writer"), launchContext(fixture.repo, fixture.parentSession));
	await childExited(running);

	return running;
}

/** Put the run into its soft-deadline wrap-up, as the watcher does when the warning threshold passes. */
function openWrapUp(running: RunningSubagent): void {
	running.timeoutBudget = { timeoutSeconds: 120 };
	running.timeoutWarnThreshold = 80;
	running.timeoutWrapUp = { kind: "timeout", seconds: 120, threshold: 80 };
	running.timeoutWrapUpDeadlineAt = running.startTime + 120_000;
}

const RESTART_RUNTIME = { getShellReadyDelayMs: () => 0 };

/** Wait until the record says `state`: the watch's own `running` mark lands asynchronously. */
async function recordSays(recordsFolder: string, state: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		// oxlint-disable-next-line no-await-in-loop -- poll: each read follows the previous delay.
		if ((await readRecord(recordsFolder)).state === state) return;

		// oxlint-disable-next-line no-await-in-loop -- poll: each read follows the previous delay.
		await new Promise((resolve) => setTimeout(resolve, 10));
	}

	throw new Error(`the record in ${recordsFolder} never said ${state}`);
}

/** A shutdown runtime that holds only `running`. */
function shutdownRuntimeFor(running: RunningSubagent) {
	return {
		runningSubagents: new Map([[running.id, running]]),
		completedSubagentResults: new Map(),
		parentCloseEscalationMs: 10,
		updateWidget: () => {},
		closeRunningSurface: () => Promise.resolve(),
	};
}

/** The folder stays with the launch snapshot on the branch: nothing was captured and nothing removed. */
function assertUntouched(fixture: Fixture, running: RunningSubagent): void {
	const { record } = worktreeOf(running);

	assert.ok(existsSync(join(record.worktreePath, "added.txt")), "the folder and the child's work stay");
	assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "nothing was captured");
	assert.equal(readWorktreeSidecar(running.sessionFile), null, "no capture, no sidecar");
}

void describe("worktree children at parent exit", () => {
	isolateGitForSuite();
	afterEach(() => {
		killFixtureGroups();
		resetSubagentStateForTest();
	});

	void it("captures a terminated child within the shutdown budget and keeps its changed branch", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "writer", "mode: background\nauto-exit: true\nworktree: true");
		const running = await launchWatched(fixture, `${CHANGE}\nexec sleep 30`);
		await changedFileWritten(running);
		const worktree = running.worktree;
		assert.ok(worktree);

		await shutdownSubagentsForTest();

		const { record, recordsFolder } = worktree;
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);
		assert.ok(!existsSync(record.worktreePath), "the folder is removed within the budget");
		assert.equal(gitOut(fixture.repo, ["show", `${record.branch}:top.txt`]), "changed\n", "the branch holds the work");
		assert.equal((await readRecord(recordsFolder)).state, "captured");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
		assert.deepEqual(
			readWorktreeSidecar(running.sessionFile),
			{ lastCaptureCommit: tip, handoffWithChangesDelivered: false },
			"a closed parent received no handoff, so none counts as delivered",
		);
		assert.match(runEndNote(await running.completionPromise), /## Worktree handoff/);
	});

	void it("leaves a child that is not proven stopped when the budget runs out for the sweep", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "writer", "mode: background\nauto-exit: true\nworktree: true");
		const running = await launchWatched(fixture, `${CHANGE}\ntrap '' TERM\nsleep 30`);
		const pid = running.childProcess?.pid;
		assert.ok(pid);
		adoptFixtureGroup(pid);
		await changedFileWritten(running);
		const worktree = running.worktree;
		assert.ok(worktree);

		await shutdownSubagentsForTest({ worktreeCaptureBudgetMs: 300 });

		const { record, recordsFolder } = worktree;
		assert.ok(existsSync(record.worktreePath), "the folder stays");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "nothing was captured");
		assert.equal((await readRecord(recordsFolder)).state, "stopping");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released for the sweep");

		process.kill(-pid, "SIGKILL");
		const note = runEndNote(await running.completionPromise);
		assert.ok(note.includes(`The child worktree ${record.worktreePath} was kept`), note);
		assert.match(note, /shutdown budget of 300 ms ran out/);
		assert.ok(existsSync(record.worktreePath), "a run given up at exit never captures later");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit);
		assert.equal(readWorktreeSidecar(running.sessionFile), null);
	});
	void it("hands a continued child over to the sweep: its old watcher captures, writes, and removes nothing", async () => {
		const fixture = startWriter("background", "\nparent-close-policy: continue");
		const running = await launchExited(fixture);
		assert.equal(running.parentClosePolicy, "continue");
		const watcher = deferred<SubagentResult>();
		running.completionPromise = watchWorktreeRun(running, () => watcher.promise);
		const { recordsFolder } = worktreeOf(running);

		await shutdownSubagentsForTest();
		// Another sweep takes the claim the parent gave up.
		const sweep = await acquireClaim(recordsFolder, { pid: process.pid, pgid: process.pid, sessionId: "sweep" });
		watcher.resolve(exitedResult(running));
		const result = await running.completionPromise;

		assertUntouched(fixture, running);
		assert.equal((await readRecord(recordsFolder)).state, "running", "the record still says running");
		assert.equal(readOwnerFile(recordsFolder).nonce, sweep.owner.nonce, "the other claim is intact");
		const note = runEndNote(result);
		assert.match(note, /left to the leftover sweep/);
		assert.doesNotMatch(note, /## Worktree handoff/);
		await sweep.release();
	});

	void it("gives up a run end still waiting for proof when the budget runs out; the late proof captures nothing", async () => {
		const fixture = startWriter("background");
		const running = await launchExited(fixture);
		running.abortController = new AbortController();
		const proof = deferred<boolean>();
		running.completionPromise = watchWorktreeRun(running, () => Promise.resolve(exitedResult(running)), {
			isGone: () => proof.promise,
		});
		const { recordsFolder } = worktreeOf(running);

		await shutdownSubagentsForTest({ worktreeCaptureBudgetMs: 50 });

		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released when shutdown returns");
		assert.equal((await readRecord(recordsFolder)).state, "stopping");
		proof.resolve(true);
		const note = runEndNote(await running.completionPromise);
		assertUntouched(fixture, running);
		assert.equal((await readRecord(recordsFolder)).state, "stopping", "the late run end writes nothing");
		assert.match(note, /shutdown budget of 50 ms ran out/);
	});

	void it("waits for a capture in flight at the budget and releases the claim only after it settled", async () => {
		const fixture = startWriter("background");
		const running = await launchExited(fixture);
		running.abortController = new AbortController();
		const indexUpdated = deferred<undefined>();
		const resumeCapture = deferred<undefined>();
		running.completionPromise = watchWorktreeRun(running, () => Promise.resolve(exitedResult(running)), {
			captureHooks: {
				afterIndexUpdate: () => {
					indexUpdated.resolve(undefined);

					return resumeCapture.promise;
				},
			},
		});
		const { record, recordsFolder } = worktreeOf(running);
		await indexUpdated.promise;

		let shutdownReturned = false;

		const shutdown = (async () => {
			await shutdownSubagentsForTest({ worktreeCaptureBudgetMs: 50 });
			shutdownReturned = true;
		})();

		await new Promise((resolve) => setTimeout(resolve, 200));

		assert.equal(shutdownReturned, false, "shutdown waits for the capture in flight");
		assert.ok(existsSync(join(recordsFolder, "claim")), "the claim is held while the capture runs");
		resumeCapture.resolve(undefined);
		await shutdown;
		assert.ok(!existsSync(record.worktreePath), "the capture finished and removed the folder");
		assert.equal((await readRecord(recordsFolder)).state, "captured");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released after the capture");
		assert.match(runEndNote(await running.completionPromise), /## Worktree handoff/);
	});

	void it("gives up instead of capturing when the proof arrives after the shutdown deadline", async () => {
		const fixture = startWriter("background");
		const running = await launchExited(fixture);
		const proof = deferred<boolean>();

		const completion = watchWorktreeRun(running, () => Promise.resolve(exitedResult(running)), {
			isGone: () => proof.promise,
		});

		const { recordsFolder } = worktreeOf(running);

		limitWorktreeRunEnd(running, Date.now() - 1, "the parent exited and its shutdown budget ran out");
		proof.resolve(true);
		const note = runEndNote(await completion);

		assertUntouched(fixture, running);
		assert.equal((await readRecord(recordsFolder)).state, "stopping");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released for the sweep");
		assert.match(note, /shutdown budget ran out/);
	});

	void it("keeps the folder of an interactive child whose pane could not be closed at parent exit", async () => {
		const fixture = startWriter("interactive");
		useFakeHerdrCoreTerminal(fixture, true);
		useFakePi(CHANGE_FILES);
		const running = await launchInteractive(fixture);
		const { record, recordsFolder } = worktreeOf(running);
		await writeChildIdentity(recordsFolder, await reapedIdentity());
		const controller = new AbortController();
		running.abortController = controller;
		// The watcher ends a moment after the abort, as a real one does once it noticed.
		running.completionPromise = watchWorktreeRun(
			running,
			() =>
				new Promise((resolve) => {
					controller.signal.addEventListener("abort", () => {
						setTimeout(() => resolve(exitedResult(running, { error: "cancelled", exitCode: 1 })), 50);
					});
				}),
		);

		await shutdownSubagentsForParentExitWithRuntime(
			{
				runningSubagents: new Map([[running.id, running]]),
				completedSubagentResults: new Map(),
				parentCloseEscalationMs: 10,
				updateWidget: () => {},
				closeRunningSurface: () => Promise.reject(new Error("pane busy")),
			},
			{ worktreeCaptureBudgetMs: 5000 },
		);

		assert.ok(existsSync(record.worktreePath), "the folder stays");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "nothing was captured");
		assert.equal((await readRecord(recordsFolder)).state, "stopping");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released for the sweep");
		assert.match(runEndNote(await running.completionPromise), /closing its pane at parent exit failed: pane busy/);
	});
	void it("hands a continued child over before its timeout restart: the old watcher starts no replacement and leaves the sweep's records alone", async () => {
		const fixture = startWriter("background", "\nparent-close-policy: continue");
		const running = await launchExited(fixture);
		const { recordsFolder } = worktreeOf(running);
		const startWatch = deferred<undefined>();
		const controller = new AbortController();
		running.abortController = controller;

		running.completionPromise = watchWorktreeRun(running, async () => {
			await startWatch.promise;

			return watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile: () => {},
					terminateBackgroundChildProcess,
					restartForTimeoutWrapUp: (run, signal) => restartSubagentForTimeoutWrapUp(run, RESTART_RUNTIME, signal),
				},
				controller.signal,
			);
		});

		await shutdownSubagentsForParentExitWithRuntime(shutdownRuntimeFor(running), { worktreeCaptureBudgetMs: 20 });
		const sweep = await acquireClaim(recordsFolder, { pid: process.pid, pgid: process.pid, sessionId: "sweep" });
		const sweepRecord = { ...(await readRecord(recordsFolder)), state: "stopped" as const };
		await writeRecord(recordsFolder, sweepRecord);
		const marker = join(fixture.outer, "replacement-started");
		useFakePi(`cat > /dev/null\ntouch '${marker}'`);
		openWrapUp(running);
		startWatch.resolve(undefined);
		const note = runEndNote(await running.completionPromise);

		assert.ok(!existsSync(marker), "no replacement child was started");
		assert.deepEqual(await readRecord(recordsFolder), sweepRecord, "the sweep's record is intact");
		assert.equal(readOwnerFile(recordsFolder).nonce, sweep.owner.nonce, "the sweep's claim is intact");
		assert.match(note, /left to the leftover sweep/);
		await sweep.release();
	});

	void it("waits for a timeout restart in flight before it hands the claim over", async () => {
		const fixture = startWriter("background", "\nparent-close-policy: continue");
		const running = await launchExited(fixture);
		const { recordsFolder } = worktreeOf(running);
		running.completionPromise = watchWorktreeRun(running, () => new Promise<SubagentResult>(() => {}));
		await recordSays(recordsFolder, "running");
		openWrapUp(running);
		useFakePi("cat > /dev/null");
		// Hold both record writes of the restart: `restarting` before the replacement starts, `running` after it started.
		const restarting = holdRecordWrite(recordsFolder, "restarting");
		const started = holdRecordWrite(recordsFolder, "running");

		try {
			const restart = restartSubagentForTimeoutWrapUp(running, RESTART_RUNTIME);
			await restarting.reached;
			let handedOver = false;

			const handOver = (async () => {
				await handOverWorktreeRun(running);
				handedOver = true;
			})();

			restarting.release();
			await started.reached;
			await new Promise((resolve) => setTimeout(resolve, 100));

			assert.equal(handedOver, false, "the hand-over waits for the restart in flight");
			assert.ok(existsSync(join(recordsFolder, "claim")), "the claim is held while the restart runs");
			started.release();
			await restart;
			await handOver;
			assert.equal(
				(await readRecord(recordsFolder)).state,
				"running",
				"the restart's writes landed before the hand-over",
			);
			assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released after the restart");
		} finally {
			started.restore();
			restarting.restore();
		}
	});

	void it("returns from shutdown only after a give-up in flight wrote stopping and released the claim", async () => {
		const fixture = startWriter("background");
		const running = await launchExited(fixture);
		running.abortController = new AbortController();
		const { recordsFolder } = worktreeOf(running);
		const held = holdRecordWrite(recordsFolder, "stopping");

		try {
			running.completionPromise = watchWorktreeRun(running, () => Promise.resolve(exitedResult(running)), {
				isGone: () => Promise.resolve(true),
			});
			// The proof arrives after the deadline, so the run end gives the run up itself.
			limitWorktreeRunEnd(running, Date.now() - 1, "the parent exited and its shutdown budget ran out");
			await held.reached;
			let shutdownReturned = false;

			const shutdown = (async () => {
				await shutdownSubagentsForParentExitWithRuntime(shutdownRuntimeFor(running), { worktreeCaptureBudgetMs: 1 });
				shutdownReturned = true;
			})();

			await new Promise((resolve) => setTimeout(resolve, 100));

			assert.equal(shutdownReturned, false, "shutdown waits for the give-up in flight");
			held.release();
			await shutdown;
			assert.equal((await readRecord(recordsFolder)).state, "stopping");
			assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released when shutdown returns");
			assert.match(runEndNote(await running.completionPromise), /shutdown budget ran out/);
		} finally {
			held.restore();
		}
	});

	void it("reports a failed give-up at the deadline and still releases the claim", async () => {
		const fixture = startWriter("background");
		const running = await launchExited(fixture);
		const { recordsFolder } = worktreeOf(running);
		const held = holdRecordWrite(recordsFolder, "stopping");

		try {
			const completion = watchWorktreeRun(running, () => Promise.resolve(exitedResult(running)), {
				isGone: () => Promise.resolve(true),
			});

			limitWorktreeRunEnd(running, Date.now() - 1, "the parent exited and its shutdown budget ran out");
			await held.reached;
			held.release(new Error("disk full"));
			const note = runEndNote(await completion);

			assert.match(note, /nothing was captured, because the parent exited and its shutdown budget ran out/);
			assert.ok(
				note.includes(
					`Giving up the records in ${recordsFolder} failed: writing the record as stopping failed: disk full`,
				),
				note,
			);
			assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released all the same");
			assertUntouched(fixture, running);
		} finally {
			held.restore();
		}
	});
});
