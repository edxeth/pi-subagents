import { originalArgv } from "../../../../test/support/pi-started-with-prompt.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, describe, it } from "../../../../test/support/index.ts";
import { isolateAmbientSpawnGrant } from "../../../../test/support/ambient-spawn-grant.ts";
import { toolContext } from "../../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { trustProjectForTest } from "../../../../test/support/project-trust.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../../types.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../subagent-tools.ts";
import { detailsOf } from "../../../../test/support/report-details.ts";
import { getLaunchedSubagentResult } from "../../../wiring.ts";
import { resetSubagentState, setRunningSubagent } from "../../../../test/support/running-subagents.ts";

process.argv = originalArgv;

isolateAmbientSpawnGrant();

function backgroundRuntime(watched: string[]) {
	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({ mode: "background", async: true, autoExit: true }),
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: async (params: SubagentParamsInput) => {
			const running: RunningSubagent = {
				id: "background-child",
				name: params.name,
				task: params.task,
				title: params.title,
				agent: params.agent,
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				blocking: params.blocking,
				async: params.async,
				startTime: Date.now(),
				sessionFile: "/tmp/background-child.jsonl",
			};

			setRunningSubagent(running);

			return running;
		},
		launchSubagent: async () => {
			throw new Error("this suite launches background agents only");
		},
		watchBackgroundSubagent: async (running) => {
			watched.push(running.name);

			return {
				name: running.name,
				task: running.task,
				summary: "child result",
				summarySource: "subagent",
				sessionFile: running.sessionFile,
				exitCode: 0,
				elapsed: 1,
			};
		},
		watchSubagent: async () => {
			throw new Error("this suite launches background agents only");
		},
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: (running, signal) => getLaunchedSubagentResult(running, signal),
		stopRunningSubagent: async () => {},
	};

	return runtime;
}

void describe("launches from a TUI session started as pi @<task file>, the way an interactive subagent starts", () => {
	afterEach(() => resetSubagentState());

	void it("returns at once with a later report, as the roster's later_message promises", async () => {
		const recorder = new ExtensionRecorder();
		registerSubagentCoreTools(recorder, () => true, backgroundRuntime([]));
		const tool = recorder.tools.get("subagent");

		if (!tool) throw new Error("subagent tool was not registered");

		const sessionManager = SessionManager.inMemory();
		sessionManager.setSessionFile("/tmp/startup-prompt-parent.jsonl");

		const result = await tool.execute(
			"startup-prompt-call",
			{ agent: "bg-child", name: "bg-child", title: "Background child", task: "Report later" },
			undefined,
			undefined,
			toolContext({
				hasUI: true,
				cwd: process.cwd(),
				isProjectTrusted: trustProjectForTest(process.cwd()),
				sessionManager,
			}),
		);

		const details = detailsOf(result);
		assert.equal(details.status, "started");
		assert.notEqual(details.async, false);
	});
});
