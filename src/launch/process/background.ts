import { clearSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import type { PersistedVerifierRunLaunchMetadata } from "../../session/session-files.ts";
import type { SubagentParamsInput } from "../../types.ts";
import { untilChildSpawns } from "../../child-run/watch/child-start-wait.ts";
import { type ProvisionedChildWorktree, runDiscardingOnFailure } from "../../worktree/lifecycle/worktree-launch.ts";
import { coordinateSubagentLaunch } from "../launch-coordinator.ts";
import type { SubagentLaunchContext } from "../prep.ts";
import { startBackgroundChild } from "./background-child.ts";
import { getPiInvocation } from "./child-command.ts";
import { resolveDenyEnvPatterns } from "./child-env.ts";
import { buildChildPiArgs, type ChildTask, writeChildTask } from "./child-pi-args.ts";
import { type LaunchRuntime, newRunId, newRunningRecord, startRunClock } from "./running-record.ts";

export async function buildBackgroundLaunchPlan(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	options: {
		frozenTask?: ChildTask;
		provisionedWorktree?: ProvisionedChildWorktree;
		verifierRun?: PersistedVerifierRunLaunchMetadata;
	} = {},
) {
	const launch = await coordinateSubagentLaunch(params, ctx, {
		mode: "background",
		provisionedWorktree: options.provisionedWorktree,
		verifierRun: options.verifierRun,
	});

	return runDiscardingOnFailure(launch.worktree, async () => {
		const task = options.frozenTask ?? (await writeChildTask(launch, params, ctx));
		const args = buildChildPiArgs(launch, params, ctx, task.taskArg);

		return {
			launch,
			args,
			...task,
			invocation: getPiInvocation(args),
			denyPatterns: resolveDenyEnvPatterns(launch.prepared.agentDefs?.denyEnv),
		};
	});
}

export async function launchBackgroundSubagentWithRuntime(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	runtime: LaunchRuntime,
) {
	const { launch, invocation, denyPatterns } = await buildBackgroundLaunchPlan(params, ctx);
	const { prepared } = launch;
	const startTime = startRunClock(launch);
	const running = newRunningRecord(params, launch, { id: newRunId(), startTime }, runtime);

	clearSubagentExitSidecar(prepared.subagentSessionFile);

	await runDiscardingOnFailure(launch.worktree, async () => {
		const child = startBackgroundChild(running, {
			name: prepared.sessionTitle ?? params.name,
			invocation,
			cwd: launch.childCwd,
			envOverrides: launch.envVars,
			denyPatterns,
			parentClosePolicy: running.parentClosePolicy,
		});

		// WARNING: a hosted child is past its start gate, so nothing may discard its worktree any more.
		if (launch.worktree && running.hostedTerminal === undefined) await untilChildSpawns(child);
	});

	return running;
}
