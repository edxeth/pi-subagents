import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { getLiveSlotCount } from "../../src/runtime/spawn-width.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { gitLine, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, existsSync, join } from "../support/index.ts";
import { childExited, launchBackground, startWriter, useFakePi, worktreeOf } from "../support/worktree-run-end.ts";

/**
 * Until ticket 07 implements plan decision 10, `subagent_resume` refuses a
 * session that ran in a child worktree, before any side effect, with an
 * error that names the session.
 */

isolateAmbientSpawnGrant();

/** A resume runtime that records every watcher it is asked to start. */
function recordingRuntime(started: string[]): ResumeServiceRuntime {
	const watch = async (running: RunningSubagent) => {
		started.push(running.id);

		return { name: running.name, task: running.task, summary: "", exitCode: 0, elapsed: 0 };
	};

	return {
		isMuxAvailable: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: watch,
		watchSubagent: watch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
	};
}

void describe("resuming a worktree child before ticket 07", () => {
	isolateGitForSuite();

	void it("fails before any side effect and names the session", async () => {
		const fixture = startWriter("background");
		useFakePi("exit 0");
		const running = await launchBackground(fixture);
		await childExited(running);
		const { record, recordsFolder } = worktreeOf(running);
		const sessionBefore = readFileSync(running.sessionFile, "utf8");
		assert.match(sessionBefore, /"worktree"/, "the launch recorded the worktree in the session");
		const recordBefore = await readRecord(recordsFolder);
		const slotsBefore = getLiveSlotCount();
		const marker = join(fixture.outer, "resumed-child-ran");
		useFakePi(`touch '${marker}'`);
		const started: string[] = [];
		const runtime = recordingRuntime(started);

		await assert.rejects(resumeSubagentSession({ sessionFile: running.sessionFile, task: "Continue." }, runtime), {
			message: `Session ${running.sessionFile} ran in a child worktree; resuming worktree children is not supported yet.`,
		});

		assert.equal(readFileSync(running.sessionFile, "utf8"), sessionBefore, "the session file is unchanged");
		assert.deepEqual(await readRecord(recordsFolder), recordBefore, "the record is unchanged");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "the branch is unchanged");
		assert.equal(getLiveSlotCount(), slotsBefore, "no spawn slot stays taken");
		assert.equal(runtime.runningSubagents.size, 0, "nothing is registered as running");
		assert.deepEqual(started, [], "no watcher starts");
		assert.ok(!existsSync(marker), "no child process starts");
		await worktreeOf(running).claim.release();
	});
});
