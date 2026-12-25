import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { followLauncher, forgetLauncherLink, openLauncherLink } from "../../src/launch/process/launcher-link.ts";
import { watchSubagentWithRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import { shutdownSubagentsForParentExitWithRuntime } from "../../src/child-run/shutdown.ts";
import {
	claimSpawnWidthSlot,
	getLiveSlotCount,
	releaseSpawnWidthSlotOnCompletion,
	tryAcquireSlots,
} from "../../src/launch/spawn-width.ts";
import { writeAnswerWaitSidecar } from "../../src/messaging/questions/answer-wait-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createSessionFile,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	rmSync,
} from "../support/index.ts";
import { resetRuntimeSlots } from "../support/runtime-slots.ts";

const dirs: string[] = [];

async function linkedLauncher(doneSentinelFile: string) {
	const link = openLauncherLink(doneSentinelFile);
	assert.ok(link, "the parent opens a launcher link");

	const linked = new Promise<void>((resolve) => {
		const follow = followLauncher(doneSentinelFile, (state) => {
			if (state.kind !== "linked") return;
			follow?.stop();
			resolve();
		});
	});

	const socket = connect(link.socketPath);
	socket.write(`${doneSentinelFile}\n`);
	await linked;

	return socket;
}

void describe("interactive watch at parent shutdown", () => {
	afterEach(() => {
		resetRuntimeSlots("spawnWidth");

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("frees the spawn slot and launcher link of a continuing pane child and leaves its pane and files alone", async () => {
		const dir = createTestDir();
		dirs.push(dir);
		const sessionFile = createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
		const doneSentinelFile = join(dir, "done.txt");
		const socket = await linkedLauncher(doneSentinelFile);
		const watcherAbort = new AbortController();
		const closed: string[] = [];
		const cleanedUp: string[] = [];

		const running: RunningSubagent = {
			id: "continuing-pane",
			name: "continuing-pane",
			task: "keep working after the parent",
			mode: "interactive",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "continue",
			async: true,
			noSession: true,
			startTime: Date.now(),
			sessionFile,
			doneSentinelFile,
			surface: "t-continuing",
			abortController: watcherAbort,
		};

		writeAnswerWaitSidecar(sessionFile, {
			questionId: "m-1a2b3c4d",
			deadlineAt: Date.now() + 60_000,
			runStartedAt: running.startTime,
		});
		assert.equal(tryAcquireSlots(1, 1), true);
		claimSpawnWidthSlot(running);

		const completion = releaseSpawnWidthSlotOnCompletion(
			running,
			watchSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					closeRunningSurface: async (child) => {
						closed.push(child.id);
					},
					cleanupNoSessionSessionFile: (child) => {
						cleanedUp.push(child.id);
					},
				},
				watcherAbort.signal,
			),
		);

		try {
			await shutdownSubagentsForParentExitWithRuntime({
				runningSubagents: new Map([[running.id, running]]),
				completedSubagentResults: new Map(),
				parentCloseEscalationMs: 10,
				updateWidget: () => {},
				closeRunningSurface: async (child) => {
					closed.push(child.id);
				},
			});

			const settled = await Promise.race([
				completion.then(() => "settled"),
				sleep(5000).then(() => "still pending after 5 s"),
			]);

			assert.equal(settled, "settled", "the detached watch ends its completion");
			assert.equal(getLiveSlotCount(), 0, "the spawn slot is free");
			assert.equal(tryAcquireSlots(1, 1), true, "the next launch gets the slot");
			assert.equal(
				followLauncher(doneSentinelFile, () => {}),
				undefined,
				"the launcher link record is gone",
			);
			assert.deepEqual(closed, [], "the continuing pane stays open");
			assert.deepEqual(cleanedUp, [], "the running child's session file stays");
			assert.equal(watcherAbort.signal.aborted, false, "the child was not cancelled");
			assert.equal(existsSync(`${sessionFile}.wait`), true, "the child's own hold record stays");
		} finally {
			socket.destroy();
			forgetLauncherLink(doneSentinelFile);
		}
	});
});
