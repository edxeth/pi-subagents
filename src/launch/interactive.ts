import { renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSubagentDisplayTitle, isSetTabTitleToolEnabled } from "../agents/titles.ts";
import { createZellijCommandSurface } from "../mux/zellij-placement.ts";
import { getZellijShellCommand, resolveZellijTarget, type ZellijTarget } from "../mux/zellij-runtime.ts";
import { createSurface, getMuxBackend, sendShellCommand, sendShellCommandToNewSurface } from "../mux.ts";
import { clearSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { buildPiPromptArgs, getDoneSentinelFile } from "../session/session-files.ts";
import type { PersistedSubagentLaunchMetadata } from "../session/session-files.ts";
import { getSubagentToolLaunchArgs } from "../tools/policy.ts";
import { SET_TAB_TITLE_TOOL_NAME } from "../tools/tool-names.ts";
import type { RunningSubagent, SubagentParamsInput } from "../types.ts";
import { buildAppendSystemInheritancePlan, type AppendSystemInheritancePlan } from "./append-system.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { type CoordinatedSubagentLaunch, coordinateSubagentLaunch } from "./launch-coordinator.ts";
import { buildInteractiveShellCommand, type InteractiveShellCommandInput } from "./shell-command.ts";
import { PI_SUBAGENT_TIMEOUT_STARTED_AT } from "../tools/timeout-reminders.ts";
import {
	resolveSubagentNoContextFiles,
	resolveSubagentParentClosePolicy,
	resolveSubagentReportContextUsage,
	resolveSubagentTimeoutState,
} from "./policy.ts";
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
} from "./prep.ts";
import { writeSystemPromptArtifact, writeTaskArtifact } from "./prompt-artifacts.ts";
import { siblingRosterLine } from "./sibling-roster.ts";
import { expandSubagentTask } from "./task-expansion.ts";
import { awaitSpawnAcknowledgement, SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS } from "./spawn-acknowledgement.ts";
import { traceSubagentLaunch } from "./trace.ts";
import {
	ChildMayHaveStartedError,
	type LaunchedChildWorktree,
	runDiscardingOnFailure,
	runningChildWorktree,
} from "./worktree-launch.ts";

export interface InteractiveLaunchRuntime {
	getContextWindow(model: string | undefined): number | undefined;
	getShellReadyDelayMs(): number;
	/** How long a worktree launch waits for the pane to acknowledge the child's start; defaults to {@link SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS}. */
	getSpawnAcknowledgementTimeoutMs?(): number;
}

/** Pane-placement context the multiplexer adapters need to seat the child. */
function interactivePlacement(launch: Awaited<ReturnType<typeof coordinateSubagentLaunch>>) {
	const parentPaneId = Number(process.env.ZELLIJ_PANE_ID);

	const zellijContext =
		launch.launchMetadata.zellijPlacementGroupKey && Number.isInteger(parentPaneId)
			? {
					groupKey: launch.launchMetadata.zellijPlacementGroupKey,
					parentPaneId,
					policy: launch.launchMetadata.zellijPlacementPolicy,
				}
			: undefined;

	return {
		herdrContext: { policy: launch.launchMetadata.herdrPlacementPolicy },
		herdrCoreContext: { parentClosePolicy: launch.launchMetadata.parentClosePolicy },
		zellijContext,
	};
}

/** The tab-title instruction, empty when the title tool is unavailable or denied for this child. */
function tabTitleInstruction(params: SubagentParamsInput, prepared: PreparedSubagentLaunch): string {
	if (!isSetTabTitleToolEnabled() || prepared.denySet.has(SET_TAB_TITLE_TOOL_NAME)) return "";

	const agentType = params.agent ?? params.name;

	return (
		`As your FIRST action, set the tab title using set_tab_title. ` +
		`The title MUST start with [${agentType}] followed by a short description of your current task. ` +
		`Example: "[${agentType}] Analyzing auth module". Keep it concise.`
	);
}

/** Lifecycle instructions the pane prompt opens and closes with. */
interface PanePromptInstructions {
	modeHint: string;
	summaryInstruction: string;
}

function interactiveLifecycleInstructions(prepared: PreparedSubagentLaunch): PanePromptInstructions {
	if (prepared.agentDefs?.autoExit) {
		return {
			modeHint: "Complete your task autonomously.",
			summaryInstruction: "Your FINAL assistant message should summarize what you accomplished.",
		};
	}

	return {
		modeHint:
			"Manual lifecycle: the operator must close this foreground pane when done. Stay in this pane and wait for the operator to interact with you. Do not exit on your own. The operator can interact with you at any time.",
		summaryInstruction:
			"After writing your response, stay in this pane for operator interaction. Do not exit. The operator will close the pane when finished.",
	};
}

/** Compose the full prompt text the child pane receives. */
async function interactiveTask(
	params: SubagentParamsInput,
	prepared: PreparedSubagentLaunch,
	ctx: SubagentLaunchContext,
	directTask: boolean,
	envVars: Record<string, string>,
): Promise<string> {
	const { modeHint, summaryInstruction } = interactiveLifecycleInstructions(prepared);
	const roster = siblingRosterLine(prepared.agentDefs, params.agent, envVars, prepared.denySet);

	const roleBlock = getPreparedRoleBlock(prepared);

	const expandedTask = await expandSubagentTask(params.task, {
		enabled: prepared.agentDefs?.taskExpansion === "shell",
		cwd: prepared.runtimePaths.effectiveCwd ?? ctx.cwd,
	});

	// A fork's task comes straight after the inherited transcript; it carries the roster too.
	let fullTask = directTask
		? getPreparedDirectTask(prepared, `${expandedTask}${roster}`)
		: `${roleBlock}\n\n${modeHint}\n\n${tabTitleInstruction(params, prepared)}\n\n${expandedTask}${roster}\n\n${summaryInstruction}`;

	const skillInjection = getPreparedSkillInjection(prepared);

	if (skillInjection) fullTask = `${skillInjection}\n\n${fullTask}`;

	return fullTask;
}

/** System-prompt inheritance flags, materializing --system-prompt text as a launch artifact. */
function pushAppendSystemPromptArgs(
	piArgs: string[],
	plan: AppendSystemInheritancePlan,
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
): void {
	for (let i = 0; i < plan.promptArgs.length; i += 2) {
		const flag = plan.promptArgs[i];
		const text = plan.promptArgs[i + 1] ?? "";
		const value = flag === "--system-prompt" ? writeSystemPromptArtifact(params.name, text, ctx) : text;

		piArgs.push(flag, value);
	}
}

/** Every pi CLI argument except the final prompt: extensions, model, tool and skill wiring. */
function interactivePiArgs(
	prepared: PreparedSubagentLaunch,
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	launch: Pick<CoordinatedSubagentLaunch, "launchMetadata" | "boundarySystemPrompt" | "skillLaunchArgs">,
): string[] {
	const { launchMetadata, boundarySystemPrompt } = launch;
	const piArgs = getPreparedSessionLaunchArgs(prepared);
	const subagentDonePath = join(dirname(dirname(fileURLToPath(import.meta.url))), "tools", "subagent-done.ts");

	piArgs.push(...getPreparedExtensionLaunchArgs(prepared, subagentDonePath));

	piArgs.push(...getPreparedModelArgs(prepared));

	if (resolveSubagentNoContextFiles(prepared.agentDefs)) piArgs.push("--no-context-files");

	const appendSystemPlan = buildAppendSystemInheritancePlan({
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

/** Environment the child pane runs with; the parent's clock owns the timeout deadline. */
function interactiveEnvVars(
	launch: Awaited<ReturnType<typeof coordinateSubagentLaunch>>,
	prepared: PreparedSubagentLaunch,
	zellijTarget: { sessionName: string } | undefined,
	ordinarySurface: string | undefined,
	startTime: number,
): InteractiveShellCommandInput["envOverrides"] {
	const envVars = { ...launch.envVars };

	if (zellijTarget) envVars.ZELLIJ_SESSION_NAME = zellijTarget.sessionName;

	if (ordinarySurface) envVars.PI_SUBAGENT_SURFACE = ordinarySurface;

	// The child receives the parent's clock, not its own: pane startup time
	// belongs to the same deadline the watcher enforces.
	if (prepared.agentDefs?.timeout || prepared.agentDefs?.idleTimeout) {
		envVars[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(startTime);
	}

	return envVars;
}

/** A capsule taken back from the pane, and why its copy stayed on disk when removing it failed. */
type CapsuleWithdrawal = { withdrawn: false } | { withdrawn: true; leftover: string | undefined };

/**
 * Take the launch capsule back from the pane. Once this rename succeeds no launcher can start the child: one that has
 * not read the capsule finds none, and one that read it cannot remove it, which makes the launcher exit before it
 * starts the child (run-child.mjs). A failed rename means a launcher consumed the capsule: the child may have started.
 */
function withdrawCapsule(capsulePath: string): CapsuleWithdrawal {
	const withdrawn = `${capsulePath}.withdrawn`;

	try {
		renameSync(capsulePath, withdrawn);
	} catch {
		// Consumed (or never readable): only a successful rename proves the child cannot start.
		return { withdrawn: false };
	}

	// The capsule holds the child's environment; it is the parent's again, so it goes.
	try {
		rmSync(withdrawn, { force: true });
	} catch (error) {
		return {
			withdrawn: true,
			leftover: `removing the withdrawn launch capsule ${withdrawn} also failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	return { withdrawn: true, leftover: undefined };
}

/**
 * Send the launch command. A worktree launch discards its worktree when the launch fails, which is safe only when the
 * child cannot have run: after a failed send, that holds only when the capsule could be withdrawn. A send that may have
 * arrived (a timed-out send, a surface left open) with its capsule consumed keeps the worktree instead. The send error
 * stays the reported failure; a capsule copy that could not be removed is added to it.
 */
function sendLaunchCommand(
	surface: string,
	command: string,
	surfacePreCreated: boolean,
	options: { worktreeLaunch: boolean; capsulePath: string },
): void {
	try {
		if (surfacePreCreated) sendShellCommand(surface, command);
		else sendShellCommandToNewSurface(surface, command);
	} catch (error) {
		const sendFailure = error instanceof Error ? error.message : String(error);
		const withdrawal = withdrawCapsule(options.capsulePath);

		if (withdrawal.withdrawn && withdrawal.leftover !== undefined) {
			throw new Error(`${sendFailure}; ${withdrawal.leftover}`, { cause: error });
		}

		if (withdrawal.withdrawn || !options.worktreeLaunch) throw error;

		throw new ChildMayHaveStartedError(sendFailure, { cause: error });
	}
}

/** Create the pane, trace it, wait for the shell, and send the command. */
async function openInteractiveSurface(options: {
	surfaceName: string;
	zellijTarget: ZellijTarget | undefined;
	zellijContext: ReturnType<typeof interactivePlacement>["zellijContext"];
	ordinarySurface: string | undefined;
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
	/** A worktree launch: a failed send may keep the worktree (sendLaunchCommand). */
	worktreeLaunch: boolean;
}): Promise<string> {
	const { surfaceName, zellijTarget, zellijContext, ordinarySurface, command, surfacePreCreated, runtime } = options;
	let surface: string;

	try {
		if (ordinarySurface !== undefined) {
			surface = ordinarySurface;
		} else if (zellijTarget) {
			surface = await createZellijCommandSurface(
				surfaceName,
				zellijTarget,
				getZellijShellCommand(command),
				zellijContext,
			);
		} else {
			// Unreachable: no zellijTarget means createSurface produced ordinarySurface.
			throw new Error("Interactive launch resolved neither a surface nor a Zellij target.");
		}

		traceSubagentLaunch("interactive.surface", {
			id: options.id,
			name: options.params.name,
			surface,
			surfacePreCreated,
		});

		if (!surfacePreCreated && !zellijTarget) {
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

		if (!zellijTarget) sendLaunchCommand(surface, command, surfacePreCreated, options);

		return surface;
	} catch (error) {
		// The pane never received the command, so nothing will consume the
		// capsule. Delete it rather than leaving credentials on disk.
		options.dispose();
		throw error;
	}
}

/** Whether the launch was asked to run asynchronously when no explicit choice was made. */
function isAsyncLaunch(params: SubagentParamsInput): boolean {
	return params.async ?? !(params.blocking ?? false);
}

/** Delivery flags a detached interactive child starts with. */
function interactiveDeliveryFlags(params: SubagentParamsInput, prepared: PreparedSubagentLaunch) {
	return {
		blocking: params.blocking ?? false,
		async: isAsyncLaunch(params),
		autoExit: prepared.agentDefs?.autoExit ?? false,
	};
}

/** Where the child pane lands: an explicit pre-created surface, a Zellij command surface, or a fresh pane. */
async function resolveSurfacePair(
	options: { surface?: string },
	surfaceName: string,
	herdrContext: { policy: PersistedSubagentLaunchMetadata["herdrPlacementPolicy"] },
	herdrCoreContext: ReturnType<typeof interactivePlacement>["herdrCoreContext"],
	zellijContext: ReturnType<typeof interactivePlacement>["zellijContext"],
): Promise<{
	surfacePreCreated: boolean;
	zellijTarget: ZellijTarget | undefined;
	ordinarySurface: string | undefined;
}> {
	const surfacePreCreated = !!options?.surface;
	const zellijTarget = !surfacePreCreated && getMuxBackend() === "zellij" ? await resolveZellijTarget() : undefined;

	const ordinarySurface = zellijTarget
		? undefined
		: (options?.surface ??
			(await createSurface(surfaceName, {
				herdr: herdrContext,
				herdrCore: herdrCoreContext,
				zellij: zellijContext,
			})));

	return { surfacePreCreated, zellijTarget, ordinarySurface };
}

/** The input that becomes the child pane's shell command and credential capsule. */
function interactiveShellCommandInput(
	launch: Awaited<ReturnType<typeof coordinateSubagentLaunch>>,
	prepared: PreparedSubagentLaunch,
	piArgs: string[],
	envVars: Record<string, string>,
	doneSentinelFile: string,
	zellijTarget: ZellijTarget | undefined,
): InteractiveShellCommandInput {
	const shellCommandInput: InteractiveShellCommandInput = {
		cwd: launch.forcedCwd ?? prepared.runtimePaths.effectiveCwd ?? undefined,
		piArgs,
		envOverrides: envVars,
		denyEnv: prepared.agentDefs?.denyEnv,
		doneSentinelFile,
	};

	if (zellijTarget) shellCommandInput.deriveZellijPaneSurface = true;

	// Only a worktree launch waits for the start: it must remove its worktree if the child never ran.
	if (launch.worktree) shellCommandInput.acknowledgeSpawn = true;

	return shellCommandInput;
}

/**
 * Hold a worktree launch until the pane launcher reports the child's start.
 * Only a child the launcher reports as not started fails the launch, so the
 * caller discards the worktree. Without a readable report in time, the child
 * may still start: the launch stands, everything is kept, and the uncertainty
 * is reported. A report that cannot be removed changes nothing but a warning.
 */
async function confirmWorktreeChildStarted(
	worktree: LaunchedChildWorktree,
	params: SubagentParamsInput,
	doneSentinelFile: string,
	runtime: InteractiveLaunchRuntime,
): Promise<void> {
	const timeoutMs = runtime.getSpawnAcknowledgementTimeoutMs?.() ?? SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS;
	const acknowledgement = await awaitSpawnAcknowledgement(doneSentinelFile, timeoutMs);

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
): Promise<RunningSubagent> {
	const id = Math.random().toString(16).slice(2, 10);

	const launch = await coordinateSubagentLaunch(params, ctx, {
		mode: "interactive",
	});

	return runDiscardingOnFailure(launch.worktree, () =>
		startInteractiveChild(launch, { id, params, ctx, runtime, options }),
	);
}

/** Everything a coordinated interactive launch needs to open its pane. */
interface InteractiveStart {
	id: string;
	params: SubagentParamsInput;
	ctx: SubagentLaunchContext;
	runtime: InteractiveLaunchRuntime;
	options: { surface?: string } | undefined;
}

/** Open the pane and send the child command; the child starts when the pane runs it. */
async function startInteractiveChild(
	launch: CoordinatedSubagentLaunch,
	{ id, params, ctx, runtime, options }: InteractiveStart,
): Promise<RunningSubagent> {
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
	const { herdrContext, herdrCoreContext, zellijContext } = interactivePlacement(launch);
	const doneSentinelFile = getDoneSentinelFile(prepared.subagentSessionFile, id);
	const fullTask = await interactiveTask(params, prepared, ctx, directTask, launch.envVars);
	const piArgs = interactivePiArgs(prepared, params, ctx, launch);
	const startTime = Date.now();

	const { surfacePreCreated, zellijTarget, ordinarySurface } = await resolveSurfacePair(
		options ?? {},
		surfaceName,
		herdrContext,
		herdrCoreContext,
		zellijContext,
	);

	const envVars = interactiveEnvVars(launch, prepared, zellijTarget, ordinarySurface, startTime);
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

	const shellCommandInput = interactiveShellCommandInput(
		launch,
		prepared,
		piArgs,
		envVars,
		doneSentinelFile,
		zellijTarget,
	);

	const { command, capsulePath, dispose } = buildInteractiveShellCommand(shellCommandInput);

	const surface = await openInteractiveSurface({
		surfaceName,
		zellijTarget,
		zellijContext,
		ordinarySurface,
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

	if (launch.worktree) await confirmWorktreeChildStarted(launch.worktree, params, doneSentinelFile, runtime);

	return {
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
		surface,
		startTime,
		sessionFile: prepared.subagentSessionFile,
		launchEntryCount,
		modelContextWindow: runtime.getContextWindow(prepared.effectiveModel),
		model: prepared.effectiveModel,
		modelRef: prepared.effectiveModelRef,
		launchMetadata: launch.launchMetadata,
		parentInbox: launch.envVars.PI_SUBAGENT_PARENT_INBOX,
		treeDirectory: launch.envVars.PI_SUBAGENT_TREE_DIR,
		doneSentinelFile,
		zellijTarget,
		worktree: runningChildWorktree(launch.worktree),
		worktreeFallback: launch.worktreeFallback,
	};
}
