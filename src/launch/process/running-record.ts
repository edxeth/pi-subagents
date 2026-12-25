import type { RunningChildWorktree } from "../../worktree/lifecycle/worktree-record-writes.ts";
import { getSubagentDisplayTitle } from "../../agents/titles.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../types.ts";
import { runningChildWorktree } from "../../worktree/lifecycle/worktree-launch.ts";
import { launchAddresses, stampRunStart } from "../../launch-contract/child-launch-env.ts";
import type { CoordinatedSubagentLaunch } from "../launch-coordinator.ts";
import {
	resolveSubagentIdleAlert,
	resolveSubagentParentClosePolicy,
	resolveSubagentReportContextUsage,
	resolveSubagentTimeoutState,
} from "../policy.ts";

export interface LaunchRuntime {
	getContextWindow(model: string | undefined): number | undefined;
	writeWorktreeRecord?: RunningChildWorktree["writeRecord"];
}

export function newRunId() {
	return Math.random().toString(16).slice(2, 10);
}

export function startRunClock(launch: CoordinatedSubagentLaunch) {
	const startTime = Date.now();
	const { agentDefs } = launch.prepared;

	if (agentDefs?.timeout || agentDefs?.idleTimeout) stampRunStart(launch.envVars, startTime);

	return startTime;
}

export function newRunningRecord(
	params: SubagentParamsInput,
	launch: CoordinatedSubagentLaunch,
	run: { id: string; startTime: number },
	runtime: LaunchRuntime,
) {
	const { prepared, launchMetadata } = launch;
	const { agentDefs } = prepared;
	const blocking = params.blocking ?? false;

	const running: RunningSubagent = {
		id: run.id,
		name: params.name,
		task: params.task,
		title: getSubagentDisplayTitle(params),
		agent: params.agent,
		mode: launchMetadata.mode,
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: resolveSubagentParentClosePolicy(agentDefs),
		blocking,
		async: params.async ?? !blocking,
		autoExit: prepared.autoExit ?? false,
		noSession: launch.noSession,
		reportContextUsage: resolveSubagentReportContextUsage(agentDefs),
		...resolveSubagentTimeoutState(agentDefs),
		...resolveSubagentIdleAlert(agentDefs?.idleAlert),
		startTime: run.startTime,
		sessionFile: prepared.subagentSessionFile,
		launchEntryCount: launch.launchEntryCount,
		modelContextWindow: runtime.getContextWindow(prepared.effectiveModel),
		model: prepared.effectiveModel,
		modelRef: prepared.effectiveModelRef,
		launchMetadata,
		...launchAddresses(launch.envVars),
		worktree: runningChildWorktree(launch.worktree, runtime.writeWorktreeRecord),
		worktreeFallback: launch.worktreeFallback,
	};

	return running;
}
