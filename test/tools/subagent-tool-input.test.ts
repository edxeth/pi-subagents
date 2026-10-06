import {
	readSubagentCallInput,
	buildBatchChildDetails,
	hasRequiredLaunchFields,
} from "../../src/tools/subagent-call-input.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/tools/subagent-tools.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../../src/types.ts";
import {
	afterEach,
	assert,
	describe,
	ExtensionRecorder,
	it,
	resetSubagentStateForTest,
	toolContext,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

function makeRunning(params: SubagentParamsInput): RunningSubagent {
	return {
		id: params.name,
		name: params.name,
		task: params.task,
		title: params.title,
		agent: params.agent,
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: `/tmp/${params.name}.jsonl`,
	};
}

/** Registers the real subagent tool against a recording runtime and returns the launched inputs with the tool. */
function registerSubagentTool() {
	const launched: SubagentParamsInput[] = [];
	const recorder = new ExtensionRecorder();

	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({ spawning: true }),
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: async (params) => {
			launched.push(params);

			return makeRunning(params);
		},
		launchSubagent: async (params) => {
			launched.push(params);

			return makeRunning(params);
		},
		watchBackgroundSubagent: async () => new Promise<SubagentResult>(() => {}),
		watchSubagent: async () => new Promise<SubagentResult>(() => {}),
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
		stopRunningSubagent: async () => {},
		muxUnavailableResult: () => ({ content: [{ type: "text", text: "mux" }], details: {} }),
	};

	registerSubagentCoreTools(recorder.api, (name) => name === "subagent", runtime);

	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return { launched, tool };
}

const executeContext = toolContext({ hasUI: false, cwd: process.cwd() });

const privilegedOverrides = { forcedCwd: "/tmp/elsewhere", launchEnv: { SECRET: "1" } };

const child = (name: string) => ({
	name,
	task: `Task for ${name}`,
	title: `Title for ${name}`,
	agent: "worker-a",
});

void describe("subagent tool input boundary", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("drops privileged launch overrides smuggled onto a single launch", async () => {
		const { launched, tool } = registerSubagentTool();
		await tool.execute(
			"call-1",
			{ ...child("solo-scout"), ...privilegedOverrides },
			undefined,
			undefined,
			executeContext,
		);

		assert.equal(launched.length, 1);
		assert.equal("forcedCwd" in launched[0], false);
		assert.equal("launchEnv" in launched[0], false);
		assert.equal(launched[0].name, "solo-scout");
	});

	void it("drops privileged launch overrides smuggled onto every batch child", async () => {
		const { launched, tool } = registerSubagentTool();

		await tool.execute(
			"call-2",
			{
				children: [
					{ ...child("batch-one"), ...privilegedOverrides },
					{ ...child("batch-two"), ...privilegedOverrides },
				],
			},
			undefined,
			undefined,
			executeContext,
		);

		assert.deepEqual(
			launched.map((params) => params.name),
			["batch-one", "batch-two"],
		);

		for (const params of launched) {
			assert.equal("forcedCwd" in params, false);
			assert.equal("launchEnv" in params, false);
		}
	});

	void it("refuses a launch that has no task before starting anything", async () => {
		const { launched, tool } = registerSubagentTool();
		const { task: _task, ...withoutTask } = child("taskless-scout");

		await assert.rejects(tool.execute("call-3", withoutTask, undefined, undefined, executeContext), /task is required/);
		assert.equal(launched.length, 0);
	});

	void it("validates an empty children array as a single launch instead of a silent empty batch", async () => {
		const { launched, tool } = registerSubagentTool();

		await assert.rejects(
			tool.execute("call-4", { children: [] }, undefined, undefined, executeContext),
			/is required for subagent launches/,
		);
		assert.equal(launched.length, 0, "nothing may launch from an empty batch");
	});

	void it("reads launch fields of a tool_call input and rejects a wrong-typed one", () => {
		assert.deepEqual(readSubagentCallInput({ agent: "scout", cwd: "/work", async: false }), {
			agent: "scout",
			cwd: "/work",
			async: false,
		});

		assert.equal(readSubagentCallInput({ agent: 7 }), undefined);
		assert.equal(readSubagentCallInput({ ...child("bad-name"), name: 7 }), undefined);
		assert.equal(readSubagentCallInput({ async: "false" }), undefined);
	});

	void it("classifies a params object as launchable only when every launch field is a string", () => {
		assert.equal(hasRequiredLaunchFields(child("complete")), true);
		assert.equal(hasRequiredLaunchFields({ ...child("no-task"), task: undefined }), false);
		assert.equal(hasRequiredLaunchFields({ ...child("no-name"), name: undefined }), false);
		assert.equal(hasRequiredLaunchFields({ task: "only task" }), false);
	});

	void it("keeps structured result details and overlays the child's launch fields", () => {
		const childInput = child("batch-one");

		const merged = buildBatchChildDetails(
			{ content: [], details: { outputTokens: 12, name: "result-name" } },
			childInput,
		);

		assert.deepEqual(merged, {
			outputTokens: 12,
			name: "result-name",
			task: "Task for batch-one",
			title: "Title for batch-one",
			agent: "worker-a",
		});
	});

	void it("falls back to garbage-free details and the child's name when the result carries neither", () => {
		const merged = buildBatchChildDetails({ content: [], details: "garbage" }, child("batch-two"));

		assert.deepEqual(merged, {
			task: "Task for batch-two",
			title: "Title for batch-two",
			agent: "worker-a",
			name: "batch-two",
		});
	});

	void it("prefers a string result name over the child's, and tolerates a missing child", () => {
		const named = buildBatchChildDetails({ content: [], details: { name: "result-name" } }, undefined);

		assert.deepEqual(named, { name: "result-name", task: undefined, title: undefined, agent: undefined });

		// Only an absent result name falls back; an empty one is still the result's own name.
		const emptyName = buildBatchChildDetails({ content: [], details: { name: "" } }, child("batch-three"));

		assert.equal(emptyName.name, "");

		const unnamed = buildBatchChildDetails({ content: [], details: {} }, undefined);

		assert.deepEqual(unnamed, { name: undefined, task: undefined, title: undefined, agent: undefined });

		const nonStringName = buildBatchChildDetails({ content: [], details: { name: 7 } }, child("batch-three"));

		assert.equal(nonStringName.name, "batch-three");
	});
});
