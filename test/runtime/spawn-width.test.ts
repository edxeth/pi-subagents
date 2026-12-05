import { routeSubagentOutcome } from "../../src/runtime/result-router.ts";
import {
	MAX_SPAWN_WIDTH,
	claimSpawnWidthSlot,
	getEffectiveSpawnWidthLimit,
	getLiveSlotCount,
	initializeSpawnWidthForSession,
	releaseSlots,
	tryAcquireSlots,
} from "../../src/runtime/spawn-width.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/tools/subagent-tools.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { afterEach, assert, describe, it } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { textOf } from "./report-details.ts";

isolateAmbientSpawnGrant();

function makeRunning(id: string) {
	const runningSubagent: RunningSubagent = {
		id,
		name: id,
		task: "Task",
		title: "Task",
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: `/tmp/${id}.jsonl`,
	};

	return runningSubagent;
}

function makeResult() {
	const subagentResult: SubagentResult = {
		name: "worker",
		task: "Task",
		summary: "Done",
		summarySource: "subagent",
		exitCode: 0,
		elapsed: 1,
	};

	return subagentResult;
}

function registerToolWithRuntime(runtimeOverrides: Partial<SubagentToolRuntime> = {}) {
	const recorder = new ExtensionRecorder();

	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({ spawning: true }),
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: async (params) => makeRunning(params.name),
		launchSubagent: async (params) => makeRunning(params.name),
		watchBackgroundSubagent: async () => new Promise<SubagentResult>(() => {}),
		watchSubagent: async () => new Promise<SubagentResult>(() => {}),
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
		stopRunningSubagent: async () => {},
		...runtimeOverrides,
	};

	registerSubagentCoreTools(recorder, () => true, runtime);

	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return tool;
}

const child = (name: string) => ({
	name,
	task: `Task for ${name}`,
	title: `Title for ${name}`,
	agent: "worker-a",
});

void describe("spawn width semaphore", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("counts acquired slots and releases them without going below zero", () => {
		assert.equal(tryAcquireSlots(2, 3), true);
		assert.equal(getLiveSlotCount(), 2);
		assert.equal(tryAcquireSlots(2, 3), false);
		releaseSlots(1);
		assert.equal(getLiveSlotCount(), 1);
		assert.equal(tryAcquireSlots(2, 3), true);
		assert.equal(getLiveSlotCount(), 3);
		releaseSlots(99);
		assert.equal(getLiveSlotCount(), 0);
	});

	void it("applies the width backstop to configured and unlimited sessions", () => {
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "99";
		initializeSpawnWidthForSession();
		assert.equal(getEffectiveSpawnWidthLimit(), MAX_SPAWN_WIDTH);

		delete process.env.PI_SUBAGENT_SPAWN_WIDTH;
		initializeSpawnWidthForSession();
		assert.equal(getEffectiveSpawnWidthLimit(), MAX_SPAWN_WIDTH);
		assert.equal(tryAcquireSlots(MAX_SPAWN_WIDTH, getEffectiveSpawnWidthLimit()), true);
		assert.equal(tryAcquireSlots(1, getEffectiveSpawnWidthLimit()), false);
	});

	void it("returns a recoverable refusal with a kill remedy at the live limit", async () => {
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "1";
		initializeSpawnWidthForSession();
		assert.equal(tryAcquireSlots(1, getEffectiveSpawnWidthLimit()), true);
		let launches = 0;

		const tool = registerToolWithRuntime({
			launchBackgroundSubagent: async (params) => {
				launches++;

				return makeRunning(params.name);
			},
		});

		const result = await tool.execute(
			"call-1",
			child("worker-a"),
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		assert.match(textOf(result), /Launch width limit reached \(1\/1 slots busy\)/);
		assert.match(textOf(result), /subagent_kill/);
		assert.equal(launches, 0);
	});

	void it("rejects an oversized batch before launching or acquiring slots", async () => {
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "2";
		initializeSpawnWidthForSession();
		let launches = 0;

		const tool = registerToolWithRuntime({
			launchBackgroundSubagent: async (params) => {
				launches++;

				return makeRunning(params.name);
			},
		});

		const result = await tool.execute(
			"call-2",
			{ children: [child("worker-a"), child("worker-b"), child("worker-c")] },
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		assert.match(textOf(result), /batch of 3.*width limit.*2/i);
		assert.equal(launches, 0);
		assert.equal(getLiveSlotCount(), 0);
	});

	void it("rolls back reservations for children that were not launched", async () => {
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "3";
		initializeSpawnWidthForSession();
		let launches = 0;

		const tool = registerToolWithRuntime({
			launchBackgroundSubagent: async (params) => {
				launches++;

				if (launches === 2) throw new Error("launch failed");

				return makeRunning(params.name);
			},
		});

		await assert.rejects(
			tool.execute(
				"call-3",
				{ children: [child("worker-a"), child("worker-b"), child("worker-c")] },
				undefined,
				undefined,
				toolContext({ hasUI: false, cwd: process.cwd() }),
			),
			/launch failed/,
		);
		assert.equal(launches, 2);
		assert.equal(getLiveSlotCount(), 1);
	});

	void it("releases a claimed slot through the completion routing path", () => {
		assert.equal(tryAcquireSlots(1, 1), true);
		const running = makeRunning("completed-child");
		claimSpawnWidthSlot(running);
		setRunningSubagentForTest(running);
		routeSubagentOutcome({
			pi: { sendMessage() {} },
			running,
			result: makeResult(),
			formatElapsed: (elapsed) => `${elapsed}s`,
			updateWidget: () => {},
		});
		assert.equal(getLiveSlotCount(), 0);
	});
});
