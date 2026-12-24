import { registerSubagentCoreTools, type SubagentToolRuntime } from "../subagent-tools.ts";
import type { RunningSubagent } from "../../../types.ts";
import { afterEach, assert, describe, it } from "../../../../test/support/index.ts";
import { toolContext } from "../../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../../../../test/support/project.ts";
import { isolateAmbientSpawnGrant } from "../../../../test/support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

const executeContext = toolContext({ hasUI: false, cwd: process.cwd() });

function makeRunning(id: string, name: string) {
	return {
		id,
		name,
		task: `Task for ${name}`,
		title: `Title for ${name}`,
		agent: "worker-a",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: `/tmp/${name}.jsonl`,
	} satisfies RunningSubagent;
}

function registerKillTool() {
	const stopped: RunningSubagent[] = [];
	const recorder = new ExtensionRecorder();

	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({ spawning: true }),
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: async () => {
			throw new Error("kill tests never launch");
		},
		launchSubagent: async () => {
			throw new Error("kill tests never launch");
		},
		watchBackgroundSubagent: async () => {
			throw new Error("kill tests never watch");
		},
		watchSubagent: async () => {
			throw new Error("kill tests never watch");
		},
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
		stopRunningSubagent: async (running) => {
			stopped.push(running);
		},
	};

	registerSubagentCoreTools(recorder.api, () => true, runtime);
	const tool = recorder.tools.get("subagent_kill");

	if (!tool) throw new Error("subagent_kill tool was not registered");

	return { stopped, tool };
}

void describe("subagent kill tool", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("reports the registry's not-found error for an unknown id without stopping anything", async () => {
		const { stopped, tool } = registerKillTool();

		const result = await tool.execute("call-kill-1", { id: "nope" }, undefined, undefined, executeContext);

		const text = result.content.find((block) => block.type === "text");

		assert.match(text?.text ?? "", /No running subagent matches "nope"/);
		assert.deepEqual(result.details, { error: `No running subagent matches "nope".` });
		assert.equal(stopped.length, 0, "nothing may be stopped for an unknown id");
	});

	void it("stops a running subagent matched by id and reports the stop", async () => {
		const { stopped, tool } = registerKillTool();
		const running = makeRunning("run-1", "scout-one");

		setRunningSubagentForTest(running);

		const result = await tool.execute("call-kill-2", { id: "run-1" }, undefined, undefined, executeContext);

		const text = result.content.find((block) => block.type === "text");

		assert.match(text?.text ?? "", /Stopping subagent "scout-one" \(run-1\)\./);
		assert.deepEqual(result.details, { id: "run-1", name: "scout-one", status: "stopping" });
		assert.deepEqual(stopped, [running], "the matched running child must be handed to stopRunningSubagent");
	});
});
