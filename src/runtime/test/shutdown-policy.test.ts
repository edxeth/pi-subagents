import { ChildProcess } from "node:child_process";
import type { RunningSubagent } from "../../types.ts";
import { recordingParent } from "../../../test/runtime/parent-messages.ts";
import { releaseVerifiedRunsForReload, shutdownSubagentsForParentExitWithRuntime } from "../shutdown.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	writeFileSync,
} from "../../../test/support/index.ts";
import {
	getCompletedSubagentResultForTest,
	resetSubagentStateForTest,
	routeDetachedSubagentCompletionForTest,
	setRunningSubagentForTest,
	shutdownSubagentsForTest,
} from "../../../test/support/project.ts";

class RecordingKillChild extends ChildProcess {
	readonly kills: Array<NodeJS.Signals | number> = [];

	override kill(signal?: NodeJS.Signals | number) {
		this.kills.push(signal ?? "SIGTERM");

		return true;
	}
}

class GroupGoneChild extends RecordingKillChild {
	override readonly pid = 999_999_999;
}

void describe("subagent shutdown policy", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("falls back to killing the child directly when its process group is gone", async () => {
		const fakeChild = new GroupGoneChild();

		const running: RunningSubagent = {
			id: "orphan-group",
			name: "Orphan group",
			task: "work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/orphan-group-shutdown.jsonl",
			childProcess: fakeChild,
		};

		setRunningSubagentForTest(running);
		await shutdownSubagentsForTest();

		assert.deepEqual(fakeChild.kills, ["SIGTERM"], "an ESRCH group kill must fall back to killing the child");
	});

	void it("detaches the pane watch of a continuing child at parent exit without cancelling it", async () => {
		let detached = 0;
		const abortController = new AbortController();

		const running: RunningSubagent = {
			id: "continuing-pane",
			name: "Continuing pane",
			task: "work",
			mode: "interactive",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "continue",
			startTime: Date.now(),
			sessionFile: "/tmp/continuing-pane-shutdown.jsonl",
			surface: "t-continuing",
			abortController,
			detachWatch: () => {
				detached += 1;
			},
		};

		setRunningSubagentForTest(running);
		await shutdownSubagentsForTest();

		assert.equal(detached, 1, "the watch let go of its handles");
		assert.equal(abortController.signal.aborted, false, "the continuing child was not cancelled");
	});

	void it("leaves a child without a process id alone at shutdown", async () => {
		const fakeChild = new RecordingKillChild();

		const running: RunningSubagent = {
			id: "no-pid",
			name: "No pid",
			task: "work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/no-pid-shutdown.jsonl",
			childProcess: fakeChild,
		};

		setRunningSubagentForTest(running);
		await shutdownSubagentsForTest();

		assert.deepEqual(fakeChild.kills, [], "a child without a pid has nothing to signal");
	});

	void it("awaits interactive surface closure during session shutdown", async () => {
		let closed = 0;

		const running: RunningSubagent = {
			id: "interactive-close",
			name: "Interactive child",
			task: "Close with parent",
			mode: "interactive",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/interactive-close.jsonl",
			abortController: new AbortController(),
			surface: "pane:9",
		};

		const actions = await shutdownSubagentsForParentExitWithRuntime({
			runningSubagents: new Map([[running.id, running]]),
			completedSubagentResults: new Map(),
			parentCloseEscalationMs: 10,
			updateWidget() {},
			async closeRunningSurface(subagent) {
				assert.equal(subagent, running);
				await Promise.resolve();
				closed++;
			},
		});

		assert.deepEqual(actions, [
			{
				id: running.id,
				policy: "terminate",
				action: "terminate",
			},
		]);
		assert.equal(closed, 1);
	});

	void it("honors parent close policies during session shutdown", async () => {
		const dir = createTestDir();
		const abandonSessionFile = join(dir, "abandon-child.jsonl");
		writeFileSync(abandonSessionFile, "");

		const terminateAbort = new AbortController();
		let terminateAbortCount = 0;
		terminateAbort.signal.addEventListener("abort", () => terminateAbortCount++);

		const terminate: RunningSubagent = {
			id: "child-close-1",
			name: "Terminate child",
			task: "Stop on shutdown",
			mode: "background",
			executionState: "running",
			deliveryState: "awaited",
			parentClosePolicy: "terminate",
			resultOwner: { kind: "wait", ownerId: "wait:shutdown" },
			startTime: Date.now(),
			sessionFile: "/tmp/child-close-1.jsonl",
			abortController: terminateAbort,
		};

		const abandon: RunningSubagent = {
			id: "child-close-2",
			name: "Abandon child",
			task: "Keep running",
			mode: "background",
			executionState: "running",
			deliveryState: "awaited",
			parentClosePolicy: "continue",
			resultOwner: { kind: "wait", ownerId: "wait:shutdown-2" },
			startTime: Date.now(),
			sessionFile: abandonSessionFile,
		};

		for (const running of [terminate, abandon]) {
			setRunningSubagentForTest(running);
		}

		const actions = await shutdownSubagentsForTest({
			escalationMs: 10,
		});

		assert.deepEqual(
			actions.map(({ id, action }) => `${id}:${action}`),
			["child-close-1:terminate", "child-close-2:continue"],
		);
		assert.equal(terminateAbortCount, 1);
		assert.equal(terminate.resultOwner, undefined);
		assert.equal(abandon.resultOwner, undefined);
		assert.equal(terminate.deliveryState, "detached");
		assert.equal(abandon.deliveryState, "detached");
		assert.equal(abandon.allowSteerDelivery, false);
		assert.equal(existsSync(abandon.sessionFile), true);

		const { pi, sent } = recordingParent();
		routeDetachedSubagentCompletionForTest(pi, abandon, {
			name: abandon.name,
			task: abandon.task,
			summary: "Finished after parent shutdown",
			sessionFile: abandon.sessionFile,
			exitCode: 0,
			elapsed: 4,
		});

		assert.equal(sent.length, 0);
		assert.equal(getCompletedSubagentResultForTest(abandon.id), undefined);
	});

	void it("lets only the verified fan-outs go at a parent reload, as a real exit would, and keeps every other child", () => {
		const base = {
			task: "work",
			mode: "background" as const,
			executionState: "running" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/reload-policy.jsonl",
		};

		const ordinary: RunningSubagent = {
			...base,
			id: "ordinary",
			name: "Ordinary",
			deliveryState: "awaited",
			parentClosePolicy: "terminate",
			resultOwner: { kind: "wait", ownerId: "wait:reload-1" },
		};

		const verified: RunningSubagent = {
			...base,
			id: "verified",
			name: "Verified",
			deliveryState: "awaited",
			parentClosePolicy: "continue",
			resultOwner: { kind: "wait", ownerId: "wait:reload-2" },
			verifiedRunDir: "/tmp/runs/vf-reload",
		};

		const registry = new Map([
			[ordinary.id, ordinary],
			[verified.id, verified],
		]);

		releaseVerifiedRunsForReload(registry);

		assert.deepEqual([...registry.keys()], ["ordinary"], "the reloaded session adopts the fan-out again");
		assert.equal(verified.allowSteerDelivery, false);
		assert.equal(verified.resultOwner, undefined);
		assert.equal(verified.deliveryState, "detached");
		assert.equal(ordinary.allowSteerDelivery, undefined, "an ordinary child keeps reporting");
		assert.deepEqual(ordinary.resultOwner, { kind: "wait", ownerId: "wait:reload-1" });
		assert.equal(ordinary.deliveryState, "awaited");
	});
});
