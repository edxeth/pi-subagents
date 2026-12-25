import type { SurfaceOwner } from "../../mux/herdr-core-placement.ts";
import { createSurface, sendShellCommandToNewSurface } from "../../mux.ts";
import { clearSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import { getDoneSentinelFile } from "../../session/session-files.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../types.ts";
import {
	ChildMayHaveStartedError,
	type LaunchedChildWorktree,
	runDiscardingOnFailure,
} from "../../worktree/lifecycle/worktree-launch.ts";
import { placeChildInSurface } from "../../launch-contract/child-launch-env.ts";
import { type CoordinatedSubagentLaunch, coordinateSubagentLaunch } from "../launch-coordinator.ts";
import type { SubagentLaunchContext } from "../prep.ts";
import { buildChildPiArgs, writeChildTask } from "./child-pi-args.ts";
import { withdrawEnvCapsule } from "./env-capsule.ts";
import { forgetLauncherLink } from "../../process/launcher-link.ts";
import { type LaunchRuntime, newRunId, newRunningRecord, startRunClock } from "./running-record.ts";
import { buildInteractiveShellCommand, type InteractiveShellCommand } from "./shell-command.ts";
import {
	awaitSpawnAcknowledgement,
	type LaunchFiles,
	SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS,
	SYSTEM_LAUNCH_FILES,
} from "./spawn-acknowledgement.ts";
import { traceSubagentLaunch } from "../../trace.ts";

export interface InteractiveLaunchRuntime extends LaunchRuntime {
	getShellReadyDelayMs(): number;
	getSpawnAcknowledgementTimeoutMs?(): number;
	launchFiles?: LaunchFiles;
}

interface PaneDelivery {
	surface: string;
	shell: InteractiveShellCommand;
	worktree: LaunchedChildWorktree | undefined;
	runtime: InteractiveLaunchRuntime;
}

function sendLaunchCommand({ surface, shell, worktree, runtime }: PaneDelivery) {
	try {
		sendShellCommandToNewSurface(surface, shell.command);
	} catch (error) {
		const sendFailure = error instanceof Error ? error.message : String(error);
		const withdrawal = withdrawEnvCapsule(shell.capsulePath, runtime.launchFiles ?? SYSTEM_LAUNCH_FILES);

		if (withdrawal.withdrawn && withdrawal.leftover !== undefined) {
			throw new Error(`${sendFailure}; ${withdrawal.leftover}`, { cause: error });
		}

		if (withdrawal.withdrawn || !worktree) throw error;

		throw new ChildMayHaveStartedError(sendFailure, { cause: error });
	}
}

async function confirmWorktreeChildStarted(
	worktree: LaunchedChildWorktree,
	agent: string | undefined,
	doneSentinelFile: string,
	runtime: InteractiveLaunchRuntime,
) {
	const timeoutMs = runtime.getSpawnAcknowledgementTimeoutMs?.() ?? SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS;
	const acknowledgement = await awaitSpawnAcknowledgement(doneSentinelFile, timeoutMs, runtime.launchFiles);

	if (acknowledgement.outcome === "unconfirmed") {
		console.warn(
			`[pi-subagents] could not confirm that the pane started the child of agent "${agent}" (${acknowledgement.reason}); its child worktree ${worktree.created.worktreePath}, branch ${worktree.created.branch}, records, and claim are kept`,
		);

		return;
	}

	if (acknowledgement.cleanupWarning) {
		console.warn(`[pi-subagents] spawn acknowledgement of agent "${agent}": ${acknowledgement.cleanupWarning}`);
	}

	if (acknowledgement.outcome === "failed") {
		throw new Error(`The pane could not start the child of agent "${agent}": ${acknowledgement.error}`);
	}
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

	const surface = await createSurface(prepared.sessionTitle ?? params.name, {
		policy: launchMetadata.herdrPlacementPolicy,
		parentClosePolicy: launchMetadata.parentClosePolicy,
		owner: surfaceOwner,
	});

	placeChildInSurface(envVars, surface);
	clearSubagentExitSidecar(sessionFile);

	const doneSentinelFile = getDoneSentinelFile(sessionFile, id);

	const shell = buildInteractiveShellCommand({
		cwd: launch.forcedCwd ?? prepared.runtimePaths.effectiveCwd ?? undefined,
		piArgs,
		envOverrides: envVars,
		denyEnv: prepared.agentDefs?.denyEnv,
		doneSentinelFile,
		acknowledgeSpawn: worktree !== undefined,
	});

	try {
		traceSubagentLaunch("interactive.surface", { ...trace, surface });
		await new Promise<void>((resolve) => setTimeout(resolve, runtime.getShellReadyDelayMs()));

		traceSubagentLaunch("interactive.send", {
			...trace,
			surface,
			sessionFile,
			doneSentinelFile,
			directTask,
			piArgs,
			capsulePath: shell.capsulePath,
			envKeys: Object.keys(envVars).toSorted(),
		});

		sendLaunchCommand({ surface, shell, worktree, runtime });
	} catch (error) {
		shell.dispose();
		throw error;
	}

	if (worktree) {
		try {
			await confirmWorktreeChildStarted(worktree, params.agent, doneSentinelFile, runtime);
		} catch (error) {
			forgetLauncherLink(doneSentinelFile);
			throw error;
		}
	}

	const running: RunningSubagent = {
		...newRunningRecord(params, launch, { id, startTime }, runtime),
		surface,
		surfaceOwner,
		herdrPlacementPolicy: launchMetadata.herdrPlacementPolicy,
		doneSentinelFile,
	};

	return running;
}
