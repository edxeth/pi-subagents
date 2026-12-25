import type { SurfaceOwner } from "../../mux/herdr-core-placement.ts";
import { clearSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import { getDoneSentinelFile } from "../../session/session-files.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../types.ts";
import {
	ChildMayHaveStartedError,
	type LaunchedChildWorktree,
	runDiscardingOnFailure,
} from "../../worktree/lifecycle/worktree-launch.ts";
import { type CoordinatedSubagentLaunch, coordinateSubagentLaunch } from "../launch-coordinator.ts";
import type { SubagentLaunchContext } from "../prep.ts";
import { buildChildPiArgs, writeChildTask } from "./child-pi-args.ts";
import { type FailedPaneStart, paneStartError, startChildInPane } from "./pane-start.ts";
import { type LaunchRuntime, newRunId, newRunningRecord, startRunClock } from "./running-record.ts";
import { confirmPaneStartedChild, type LaunchFiles } from "./spawn-acknowledgement.ts";
import { traceSubagentLaunch } from "../../trace.ts";

export interface InteractiveLaunchRuntime extends LaunchRuntime {
	getSpawnAcknowledgementTimeoutMs?(): number;
	launchFiles?: LaunchFiles;
}

function failedLaunchError(failed: FailedPaneStart, worktree: LaunchedChildWorktree | undefined) {
	const failure = paneStartError(failed, "new surface");
	const { capsule } = failed;

	if (capsule?.withdrawn && capsule.leftover !== undefined) {
		return new Error(`${failure.message}; ${capsule.leftover}`, { cause: failure });
	}

	if (capsule === undefined || capsule.withdrawn || !worktree) return failure;

	return new ChildMayHaveStartedError(failure.message, { cause: failure });
}

export async function launchInteractiveSubagent(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	runtime: InteractiveLaunchRuntime,
) {
	const surfaceOwner = { sessionId: ctx.sessionManager.getSessionId(), title: ctx.sessionManager.getSessionName?.() };
	const launch = await coordinateSubagentLaunch(params, ctx, { mode: "interactive" });

	return runDiscardingOnFailure(launch.worktree, () =>
		startInteractiveChild(launch, params, ctx, runtime, surfaceOwner),
	);
}

async function startInteractiveChild(
	launch: CoordinatedSubagentLaunch,
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	runtime: InteractiveLaunchRuntime,
	surfaceOwner: SurfaceOwner,
) {
	const { prepared, launchMetadata, directTask, envVars, worktree } = launch;
	const sessionFile = prepared.subagentSessionFile;
	const id = newRunId();
	const trace = { id, name: params.name };
	traceSubagentLaunch("interactive.prepared", {
		...trace,
		agent: params.agent,
		sessionMode: launch.sessionMode,
		sessionFile,
		cwd: prepared.runtimePaths.effectiveCwd,
		model: prepared.effectiveModelRef,
		skills: prepared.effectiveSkills,
		injectSkills: prepared.effectiveInjectSkills,
	});

	const { taskArg } = await writeChildTask(launch, params, ctx);
	const piArgs = buildChildPiArgs(launch, params, ctx, taskArg);
	const startTime = startRunClock(launch);

	const doneSentinelFile = getDoneSentinelFile(sessionFile, id);

	const outcome = await startChildInPane({
		title: prepared.sessionTitle ?? params.name,
		placement: {
			policy: launchMetadata.herdrPlacementPolicy,
			parentClosePolicy: launchMetadata.parentClosePolicy,
			owner: surfaceOwner,
		},
		shellInput: (surface) => {
			clearSubagentExitSidecar(sessionFile);
			traceSubagentLaunch("interactive.surface", { ...trace, surface });

			return {
				cwd: launch.forcedCwd ?? prepared.runtimePaths.effectiveCwd ?? undefined,
				piArgs,
				envOverrides: envVars,
				denyEnv: prepared.agentDefs?.denyEnv,
				doneSentinelFile,
				acknowledgeSpawn: worktree !== undefined,
			};
		},
		beforeSend: (surface, { capsulePath }) =>
			traceSubagentLaunch("interactive.send", {
				...trace,
				surface,
				sessionFile,
				doneSentinelFile,
				directTask,
				piArgs,
				capsulePath,
				envKeys: Object.keys(envVars).toSorted(),
			}),
		keepsUnbuiltPane: true,
		launchFiles: runtime.launchFiles,
	});

	if (outcome.kind === "failed") throw failedLaunchError(outcome, worktree);

	if (worktree) {
		const { worktreePath, branch } = worktree.created;

		await confirmPaneStartedChild(
			{
				doneSentinelFile,
				child: "child",
				owner: `agent "${params.agent}"`,
				ifUnconfirmed: `its child worktree ${worktreePath}, branch ${branch}, records, and claim are kept`,
			},
			runtime.getSpawnAcknowledgementTimeoutMs?.(),
			runtime.launchFiles,
		);
	}

	const running: RunningSubagent = {
		...newRunningRecord(params, launch, { id, startTime }, runtime),
		surface: outcome.surface,
		surfaceOwner,
		herdrPlacementPolicy: launchMetadata.herdrPlacementPolicy,
		doneSentinelFile,
	};

	return running;
}
