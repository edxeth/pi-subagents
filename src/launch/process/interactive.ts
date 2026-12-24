import { renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSubagentDisplayTitle } from "../../agents/titles.ts";
import { createSurface, sendShellCommand, sendShellCommandToNewSurface } from "../../mux.ts";
import { clearSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import { runUsageFilesOf } from "../../session/run-usage.ts";
import { buildPiPromptArgs, getDoneSentinelFile } from "../../session/session-files.ts";
import type { PersistedSubagentLaunchMetadata } from "../../session/session-files.ts";
import { getSubagentToolLaunchArgs } from "../../tools/policy.ts";
import type { RunningSubagent, SubagentParamsInput, SurfaceOwner } from "../../types.ts";
import { buildAppendSystemInheritancePlan, type AppendSystemInheritancePlan } from "../append-system.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "../context-boundary.ts";
import { type CoordinatedSubagentLaunch, coordinateSubagentLaunch } from "../launch-coordinator.ts";
import { forgetLauncherLink } from "./launcher-link.ts";
import { buildInteractiveShellCommand, type InteractiveShellCommandInput } from "./shell-command.ts";
import { PI_SUBAGENT_TIMEOUT_STARTED_AT } from "../../child/timeout-reminders.ts";
import {
	resolveSubagentNoContextFiles,
	resolveSubagentParentClosePolicy,
	resolveSubagentReportContextUsage,
	resolveSubagentTimeoutState,
	resolveSubagentIdleAlert,
} from "../policy.ts";
import {
	getApprovalLaunchArgs,
	getFlagsLaunchArgs,
	getPreparedExtensionLaunchArgs,
	getPreparedModelArgs,
	getPreparedDirectTask,
	getPreparedRoleBlock,
	getPreparedSessionLaunchArgs,
	getPreparedSkillInjection,
	getPreparedSkillList,
	isPreparedChildSpawningAllowed,
	type PreparedSubagentLaunch,
	type SubagentLaunchContext,
} from "../prep.ts";
import { writeSystemPromptArtifact, writeTaskArtifact } from "../prompt-artifacts.ts";
import { siblingRosterLine } from "../sibling-roster.ts";
import { expandSubagentTask } from "../task-expansion.ts";
import {
	awaitSpawnAcknowledgement,
	type LaunchFiles,
	SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS,
	SYSTEM_LAUNCH_FILES,
} from "./spawn-acknowledgement.ts";
import { traceSubagentLaunch } from "./trace.ts";
import {
	ChildMayHaveStartedError,
	type LaunchedChildWorktree,
	runDiscardingOnFailure,
	runningChildWorktree,
} from "../../worktree/lifecycle/worktree-launch.ts";

export interface InteractiveLaunchRuntime {
	getContextWindow(model: string | undefined): number | undefined;
	getShellReadyDelayMs(): number;
	getSpawnAcknowledgementTimeoutMs?(): number;
	launchFiles?: LaunchFiles;
}

interface PanePromptInstructions {
	modeHint: string;
	summaryInstruction: string;
}

function interactiveLifecycleInstructions(prepared: PreparedSubagentLaunch) {
	if (prepared.agentDefs?.autoExit) {
		return {
			modeHint: "Complete your task autonomously.",
			summaryInstruction: "Your FINAL assistant message should summarize what you accomplished.",
		} satisfies PanePromptInstructions;
	}

	return {
		modeHint:
			"Manual lifecycle: the operator must close this foreground pane when done. Stay in this pane and wait for the operator to interact with you. Do not exit on your own. The operator can interact with you at any time.",
		summaryInstruction:
			"After writing your response, stay in this pane for operator interaction. Do not exit. The operator will close the pane when finished.",
	} satisfies PanePromptInstructions;
}

async function interactiveTask(
	params: SubagentParamsInput,
	prepared: PreparedSubagentLaunch,
	ctx: SubagentLaunchContext,
	directTask: boolean,
	envVars: Record<string, string>,
) {
	const { modeHint, summaryInstruction } = interactiveLifecycleInstructions(prepared);
	const roster = siblingRosterLine(prepared.agentDefs, params.agent, envVars, prepared.denySet);

	const roleBlock = getPreparedRoleBlock(prepared);

	const expandedTask = await expandSubagentTask(params.task, {
		enabled: prepared.agentDefs?.taskExpansion === "shell",
		cwd: prepared.runtimePaths.effectiveCwd ?? ctx.cwd,
	});

	let fullTask = directTask
		? getPreparedDirectTask(prepared, `${expandedTask}${roster}`)
		: `${roleBlock}\n\n${modeHint}\n\n${expandedTask}${roster}\n\n${summaryInstruction}`;

	const skillInjection = getPreparedSkillInjection(prepared);

	if (skillInjection) fullTask = `${skillInjection}\n\n${fullTask}`;

	return fullTask;
}

function pushAppendSystemPromptArgs(
	piArgs: string[],
	plan: AppendSystemInheritancePlan,
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
) {
	for (let i = 0; i < plan.promptArgs.length; i += 2) {
		const flag = plan.promptArgs[i];
		const text = plan.promptArgs[i + 1] ?? "";

		const value =
			flag === "--system-prompt" && plan.agentSystemPrompt !== undefined
				? writeSystemPromptArtifact(params.name, plan.agentSystemPrompt, ctx)
				: text;

		piArgs.push(flag, value);
	}
}

function interactivePiArgs(
	prepared: PreparedSubagentLaunch,
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	launch: Pick<CoordinatedSubagentLaunch, "launchMetadata" | "boundarySystemPrompt" | "skillLaunchArgs">,
) {
	const { launchMetadata, boundarySystemPrompt } = launch;
	const piArgs = getPreparedSessionLaunchArgs(prepared);
	const subagentDonePath = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "child", "subagent-done.ts");

	piArgs.push(...getPreparedExtensionLaunchArgs(prepared, subagentDonePath));

	piArgs.push(...getPreparedModelArgs(prepared));

	if (resolveSubagentNoContextFiles(prepared.agentDefs)) piArgs.push("--no-context-files");

	const appendSystemPlan = buildAppendSystemInheritancePlan({
		agentDir: prepared.runtimePaths.effectiveAgentConfigDir,
		inheritAppendSystem: launchMetadata.inheritAppendSystem === true,
		systemPromptMode: launchMetadata.systemPromptMode,
		systemPrompt: launchMetadata.systemPrompt,
		boundarySystemPrompt: boundarySystemPrompt ? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT : undefined,
	});

	pushAppendSystemPromptArgs(piArgs, appendSystemPlan, params, ctx);
	piArgs.push(...getApprovalLaunchArgs(prepared.agentDefs, "interactive"));
	piArgs.push(
		...getSubagentToolLaunchArgs(prepared.effectiveTools, prepared.denySet, isPreparedChildSpawningAllowed(prepared)),
	);
	piArgs.push(...launch.skillLaunchArgs);
	piArgs.push(...getFlagsLaunchArgs(prepared.agentDefs?.flags));

	return piArgs;
}

function interactiveEnvVars(
	launch: Awaited<ReturnType<typeof coordinateSubagentLaunch>>,
	prepared: PreparedSubagentLaunch,
	surface: string,
	startTime: number,
) {
	const envVars = { ...launch.envVars };
	envVars.PI_SUBAGENT_SURFACE = surface;

	if (prepared.agentDefs?.timeout || prepared.agentDefs?.idleTimeout) {
		envVars[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(startTime);
	}

	return envVars;
}

type CapsuleWithdrawal = { withdrawn: false } | { withdrawn: true; leftover: string | undefined };

function withdrawCapsule(capsulePath: string, files: LaunchFiles) {
	const withdrawn = `${capsulePath}.withdrawn`;

	try {
		renameSync(capsulePath, withdrawn);
	} catch {
		return { withdrawn: false } satisfies CapsuleWithdrawal;
	}

	try {
		files.remove(withdrawn);
	} catch (error) {
		return {
			withdrawn: true,
			leftover: `removing the withdrawn launch capsule ${withdrawn} also failed: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies CapsuleWithdrawal;
	}

	return { withdrawn: true, leftover: undefined } satisfies CapsuleWithdrawal;
}

function sendLaunchCommand(
	surface: string,
	command: string,
	surfacePreCreated: boolean,
	options: { worktreeLaunch: boolean; capsulePath: string; runtime: InteractiveLaunchRuntime },
) {
	try {
		if (surfacePreCreated) sendShellCommand(surface, command);
		else sendShellCommandToNewSurface(surface, command);
	} catch (error) {
		const sendFailure = error instanceof Error ? error.message : String(error);
		const withdrawal = withdrawCapsule(options.capsulePath, options.runtime.launchFiles ?? SYSTEM_LAUNCH_FILES);

		if (withdrawal.withdrawn && withdrawal.leftover !== undefined) {
			throw new Error(`${sendFailure}; ${withdrawal.leftover}`, { cause: error });
		}

		if (withdrawal.withdrawn || !options.worktreeLaunch) throw error;

		throw new ChildMayHaveStartedError(sendFailure, { cause: error });
	}
}

async function openInteractiveSurface(options: {
	surface: string;
	command: string;
	surfacePreCreated: boolean;
	runtime: InteractiveLaunchRuntime;
	id: string;
	params: SubagentParamsInput;
	sessionFile: string;
	doneSentinelFile: string;
	piArgs: string[];
	capsulePath: string;
	envKeys: string[];
	dispose: () => void;
	worktreeLaunch: boolean;
}) {
	const { surface, command, surfacePreCreated, runtime } = options;

	try {
		traceSubagentLaunch("interactive.surface", {
			id: options.id,
			name: options.params.name,
			surface,
			surfacePreCreated,
		});

		if (!surfacePreCreated) {
			await new Promise<void>((resolve) => setTimeout(resolve, runtime.getShellReadyDelayMs()));
		}

		traceSubagentLaunch("interactive.send", {
			id: options.id,
			name: options.params.name,
			surface,
			sessionFile: options.sessionFile,
			doneSentinelFile: options.doneSentinelFile,
			piArgs: options.piArgs,
			capsulePath: options.capsulePath,
			envKeys: options.envKeys,
		});

		sendLaunchCommand(surface, command, surfacePreCreated, options);

		return surface;
	} catch (error) {
		options.dispose();
		throw error;
	}
}

function isAsyncLaunch(params: SubagentParamsInput) {
	return params.async ?? !(params.blocking ?? false);
}

function interactiveDeliveryFlags(params: SubagentParamsInput, prepared: PreparedSubagentLaunch) {
	return {
		blocking: params.blocking ?? false,
		async: isAsyncLaunch(params),
		autoExit: prepared.agentDefs?.autoExit ?? false,
	};
}

async function resolveSurface(
	options: { surface?: string },
	surfaceName: string,
	launchMetadata: PersistedSubagentLaunchMetadata,
	owner: SurfaceOwner,
) {
	if (options.surface) return { surfacePreCreated: true, surface: options.surface };

	const surface = await createSurface(surfaceName, {
		policy: launchMetadata.herdrPlacementPolicy,
		parentClosePolicy: launchMetadata.parentClosePolicy,
		owner,
	});

	return { surfacePreCreated: false, surface };
}

function interactiveShellCommandInput(
	launch: Awaited<ReturnType<typeof coordinateSubagentLaunch>>,
	prepared: PreparedSubagentLaunch,
	piArgs: string[],
	envVars: Record<string, string>,
	doneSentinelFile: string,
) {
	const shellCommandInput: InteractiveShellCommandInput = {
		cwd: launch.forcedCwd ?? prepared.runtimePaths.effectiveCwd ?? undefined,
		piArgs,
		envOverrides: envVars,
		denyEnv: prepared.agentDefs?.denyEnv,
		doneSentinelFile,
	};

	if (launch.worktree) shellCommandInput.acknowledgeSpawn = true;

	return shellCommandInput;
}

async function confirmWorktreeChildStarted(
	worktree: LaunchedChildWorktree,
	params: SubagentParamsInput,
	doneSentinelFile: string,
	runtime: InteractiveLaunchRuntime,
) {
	const timeoutMs = runtime.getSpawnAcknowledgementTimeoutMs?.() ?? SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS;
	const acknowledgement = await awaitSpawnAcknowledgement(doneSentinelFile, timeoutMs, runtime.launchFiles);

	if (acknowledgement.outcome === "unconfirmed") {
		console.warn(
			`[pi-subagents] could not confirm that the pane started the child of agent "${params.agent}" (${acknowledgement.reason}); its child worktree ${worktree.created.worktreePath}, branch ${worktree.created.branch}, records, and claim are kept`,
		);

		return;
	}

	if (acknowledgement.cleanupWarning) {
		console.warn(`[pi-subagents] spawn acknowledgement of agent "${params.agent}": ${acknowledgement.cleanupWarning}`);
	}

	if (acknowledgement.outcome === "failed") {
		throw new Error(`The pane could not start the child of agent "${params.agent}": ${acknowledgement.error}`);
	}
}

export async function launchInteractiveSubagent(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	runtime: InteractiveLaunchRuntime,
	options?: { surface?: string },
) {
	const id = Math.random().toString(16).slice(2, 10);
	const surfaceOwner = { sessionId: ctx.sessionManager.getSessionId(), title: ctx.sessionManager.getSessionName?.() };

	const launch = await coordinateSubagentLaunch(params, ctx, {
		mode: "interactive",
	});

	return runDiscardingOnFailure(launch.worktree, () =>
		startInteractiveChild(launch, { id, params, ctx, runtime, options, surfaceOwner }),
	);
}

interface InteractiveStart {
	id: string;
	params: SubagentParamsInput;
	ctx: SubagentLaunchContext;
	runtime: InteractiveLaunchRuntime;
	options: { surface?: string } | undefined;
	surfaceOwner: SurfaceOwner;
}

async function startInteractiveChild(
	launch: CoordinatedSubagentLaunch,
	{ id, params, ctx, runtime, options, surfaceOwner }: InteractiveStart,
) {
	const { prepared, sessionMode, noSession, directTask } = launch;
	traceSubagentLaunch("interactive.prepared", {
		id,
		name: params.name,
		agent: params.agent,
		sessionMode,
		sessionFile: prepared.subagentSessionFile,
		cwd: prepared.runtimePaths.effectiveCwd,
		model: prepared.effectiveModelRef,
		skills: prepared.effectiveSkills,
		injectSkills: prepared.effectiveInjectSkills,
	});
	const surfaceName = prepared.sessionTitle ?? params.name;
	const doneSentinelFile = getDoneSentinelFile(prepared.subagentSessionFile, id);
	const fullTask = await interactiveTask(params, prepared, ctx, directTask, launch.envVars);
	const piArgs = interactivePiArgs(prepared, params, ctx, launch);
	const startTime = Date.now();

	const { surfacePreCreated, surface: resolvedSurface } = await resolveSurface(
		options ?? {},
		surfaceName,
		launch.launchMetadata,
		surfaceOwner,
	);

	const envVars = interactiveEnvVars(launch, prepared, resolvedSurface, startTime);
	const taskArg = `@${writeTaskArtifact(params.name, fullTask, ctx)}`;
	const promptArgs = buildPiPromptArgs(getPreparedSkillList(prepared), taskArg, directTask);
	traceSubagentLaunch("interactive.promptArgs", {
		id,
		name: params.name,
		directTask,
		taskArg,
		promptArgs,
	});
	piArgs.push(...promptArgs);

	const { launchEntryCount } = launch;
	clearSubagentExitSidecar(prepared.subagentSessionFile);

	const shellCommandInput = interactiveShellCommandInput(launch, prepared, piArgs, envVars, doneSentinelFile);

	const { command, capsulePath, dispose } = buildInteractiveShellCommand(shellCommandInput);

	const surface = await openInteractiveSurface({
		surface: resolvedSurface,
		command,
		surfacePreCreated,
		runtime,
		id,
		params,
		sessionFile: prepared.subagentSessionFile,
		doneSentinelFile,
		piArgs,
		capsulePath,
		envKeys: Object.keys(envVars).toSorted(),
		dispose,
		worktreeLaunch: launch.worktree !== undefined,
	});

	if (launch.worktree) {
		try {
			await confirmWorktreeChildStarted(launch.worktree, params, doneSentinelFile, runtime);
		} catch (error) {
			forgetLauncherLink(doneSentinelFile);
			throw error;
		}
	}

	const running: RunningSubagent = {
		id,
		name: params.name,
		task: params.task,
		title: getSubagentDisplayTitle(params),
		agent: params.agent,
		mode: "interactive",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: resolveSubagentParentClosePolicy(prepared.agentDefs),
		...interactiveDeliveryFlags(params, prepared),
		noSession,
		reportContextUsage: resolveSubagentReportContextUsage(prepared.agentDefs),
		...resolveSubagentTimeoutState(prepared.agentDefs),
		...resolveSubagentIdleAlert(prepared.agentDefs?.idleAlert),
		surface,
		surfaceOwner,
		herdrPlacementPolicy: launch.launchMetadata.herdrPlacementPolicy,
		startTime,
		sessionFile: prepared.subagentSessionFile,
		launchEntryCount,
		modelContextWindow: runtime.getContextWindow(prepared.effectiveModel),
		model: prepared.effectiveModel,
		modelRef: prepared.effectiveModelRef,
		launchMetadata: launch.launchMetadata,
		parentInbox: launch.envVars.PI_SUBAGENT_PARENT_INBOX,
		treeDirectory: launch.envVars.PI_SUBAGENT_TREE_DIR,
		runUsageFiles: runUsageFilesOf(launch.envVars),
		doneSentinelFile,
		worktree: runningChildWorktree(launch.worktree),
		worktreeFallback: launch.worktreeFallback,
	};

	return running;
}
