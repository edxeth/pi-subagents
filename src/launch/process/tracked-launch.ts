import { runningSubagents, widgetManager } from "../../child-run/state.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../types.ts";
import type { SubagentLaunchContext } from "../prep.ts";
import { launchBackgroundSubagentWithRuntime } from "./background.ts";
import { type InteractiveLaunchRuntime, launchInteractiveSubagent } from "./interactive.ts";
import type { LaunchRuntime } from "./running-record.ts";
import { getShellReadyDelayMs } from "./shell-ready-delay.ts";

const LAUNCH_RUNTIME: InteractiveLaunchRuntime = {
	getContextWindow: (modelRef) => widgetManager.resolveModelContextWindow(modelRef),
	getShellReadyDelayMs,
};

function track(running: RunningSubagent) {
	runningSubagents.set(running.id, running);

	return running;
}

export async function launchBackgroundSubagent(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	runtime: LaunchRuntime = LAUNCH_RUNTIME,
) {
	return track(await launchBackgroundSubagentWithRuntime(params, ctx, runtime));
}

export async function launchSubagent(params: SubagentParamsInput, ctx: SubagentLaunchContext) {
	return track(await launchInteractiveSubagent(params, ctx, LAUNCH_RUNTIME));
}
