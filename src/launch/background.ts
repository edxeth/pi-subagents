import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSubagentDisplayTitle } from "../agents/titles.ts";
import type { AgentDefaults } from "../agents/definitions.ts";
import { clearSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { buildPiPromptArgs, type PersistedVerifierRunLaunchMetadata } from "../session/session-files.ts";
import { getSubagentToolLaunchArgs } from "../tools/policy.ts";
import type { BackgroundChildProcess, RunningSubagent, SubagentParamsInput } from "../types.ts";
import { buildAppendSystemInheritancePlan } from "./append-system.ts";
import { type HostedBackgroundOutcome, startHostedBackgroundChild } from "./background-host.ts";
import { getPiInvocation, getSubagentChildProcessEnv } from "./child-command.ts";
import { resolveDenyEnvPatterns } from "./child-env.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { coordinateSubagentLaunch, type CoordinatedSubagentLaunch } from "./launch-coordinator.ts";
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
import { writeTaskArtifact } from "./prompt-artifacts.ts";
import { siblingRosterLine } from "./sibling-roster.ts";
import { expandSubagentTask } from "./task-expansion.ts";
import { type ProvisionedChildWorktree, runDiscardingOnFailure, runningChildWorktree } from "./worktree-launch.ts";

export interface BackgroundLaunchRuntime {
	getContextWindow(model: string | undefined): number | undefined;
}

export interface BackgroundLaunchPlan {
	launch: Awaited<ReturnType<typeof coordinateSubagentLaunch>>;
	/** Complete child argv after the executable. */
	args: string[];
	/** The composed prompt text (role block + task); the verifier `problem`. */
	fullTask: string;
	/** The `@<artifact>` prompt arg that carries fullTask. */
	taskArg: string;
	invocation: ReturnType<typeof getPiInvocation>;
	denyPatterns: string[];
}

/**
 * Resolve one background launch up to (but not including) the spawn. The
 * verified fan-out orchestrator reuses this to build N launches: with a
 * frozen `taskArg` the task is not re-expanded and no new artifact is
 * written, so every candidate receives byte-identical prompt bytes.
 */
export async function buildBackgroundLaunchPlan(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	options: {
		frozenTaskArg?: string;
		frozenFullTask?: string;
		spawningDenied?: boolean;
		/** The worktree a verified fan-out attempt runs in, made by the fan-out launch. */
		provisionedWorktree?: ProvisionedChildWorktree;
		/** The verified run and attempt index of a fan-out attempt. */
		verifierRun?: PersistedVerifierRunLaunchMetadata;
	} = {},
): Promise<BackgroundLaunchPlan> {
	const launch = await coordinateSubagentLaunch(
		params,
		{ ...ctx, autoExit: true },
		{ mode: "background", provisionedWorktree: options.provisionedWorktree, verifierRun: options.verifierRun },
	);

	return runDiscardingOnFailure(launch.worktree, () => planCoordinatedBackgroundLaunch(launch, params, ctx, options));
}

async function planCoordinatedBackgroundLaunch(
	launch: CoordinatedSubagentLaunch,
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	options: { frozenTaskArg?: string; frozenFullTask?: string; spawningDenied?: boolean },
): Promise<BackgroundLaunchPlan> {
	const { prepared, directTask } = launch;
	const subagentDonePath = join(dirname(dirname(fileURLToPath(import.meta.url))), "tools", "subagent-done.ts");
	let fullTask: string;

	if (options.frozenFullTask !== undefined) {
		// Byte-identical fan-out candidates: skip expansion entirely and reuse
		// the frozen text from candidate 1.
		fullTask = options.frozenFullTask;
	} else {
		const roleBlock = getPreparedRoleBlock(prepared);

		const modeHint = prepared.agentDefs?.autoExit
			? "Complete your task autonomously."
			: "Manual lifecycle: do not stop after your final text. After completing the task, you MUST call the subagent_done tool unless you intentionally need the human operator to terminate this session. If operator close is required, say exactly `MANUAL CLOSE REQUIRED:` followed by the reason and wait.";

		const summaryInstruction = prepared.agentDefs?.autoExit
			? "Your FINAL assistant message should summarize what you accomplished."
			: "Your FINAL assistant message before calling subagent_done, or before asking for manual close, should summarize what you accomplished. After that final message, immediately call subagent_done.";

		const expandedTask = await expandSubagentTask(params.task, {
			enabled: prepared.agentDefs?.taskExpansion === "shell",
			cwd: prepared.runtimePaths.effectiveCwd ?? ctx.cwd,
		});

		const roster = siblingRosterLine(prepared.agentDefs, params.agent, launch.envVars, prepared.denySet);

		// A fork's task comes straight after the inherited transcript; it carries the roster too.
		fullTask = directTask
			? getPreparedDirectTask(prepared, `${expandedTask}${roster}`)
			: `${roleBlock}\n\n${modeHint}\n\n${expandedTask}${roster}\n\n${summaryInstruction}`;
		const skillInjection = getPreparedSkillInjection(prepared);

		if (skillInjection) fullTask = `${skillInjection}\n\n${fullTask}`;
	}

	const args: string[] = [
		"-p",
		...getPreparedSessionLaunchArgs(prepared),
		...getPreparedExtensionLaunchArgs(prepared, subagentDonePath),
	];

	args.push(...getPreparedModelArgs(prepared));

	if (resolveSubagentNoContextFiles(prepared.agentDefs)) args.push("--no-context-files");

	const appendSystemPlan = buildAppendSystemInheritancePlan({
		inheritAppendSystem: launch.launchMetadata.inheritAppendSystem === true,
		systemPromptMode: launch.launchMetadata.systemPromptMode,
		systemPrompt: launch.launchMetadata.systemPrompt,
		boundarySystemPrompt: launch.boundarySystemPrompt ? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT : undefined,
	});

	args.push(...appendSystemPlan.promptArgs);
	args.push(...getApprovalLaunchArgs(prepared.agentDefs, "background"));
	args.push(
		...getSubagentToolLaunchArgs(
			prepared.effectiveTools,
			prepared.denySet,
			options.spawningDenied ? false : isPreparedChildSpawningAllowed(prepared),
		),
	);
	args.push(...launch.skillLaunchArgs);
	args.push(...getFlagsLaunchArgs(prepared.agentDefs?.flags));

	const taskArg = options.frozenTaskArg ?? `@${writeTaskArtifact(params.name, fullTask, ctx)}`;

	for (const promptArg of buildPiPromptArgs(getPreparedSkillList(prepared), taskArg, directTask)) {
		args.push(promptArg);
	}

	return {
		launch,
		args,
		fullTask,
		taskArg,
		invocation: getPiInvocation(args),
		denyPatterns: resolveDenyEnvPatterns(prepared.agentDefs?.denyEnv),
	};
}

const OUTPUT_TAIL_CHARS = 4000;

function rememberTail(current: string | undefined, chunk: Buffer | string): string {
	return `${current ?? ""}${chunk.toString()}`.slice(-OUTPUT_TAIL_CHARS);
}

/** The child receives the parent's clock so its launch contract and any report-only continuation match the deadline the watcher enforces. */
function stampTimeoutClock(
	envVars: Record<string, string>,
	agentDefs: AgentDefaults | null | undefined,
	startTime: number,
): void {
	if (agentDefs?.timeout || agentDefs?.idleTimeout) envVars[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(startTime);
}

function resolveBackgroundAsyncFlag(params: SubagentParamsInput): boolean {
	return params.async ?? !(params.blocking ?? false);
}

function buildBackgroundRunningRecord(
	params: SubagentParamsInput,
	prepared: PreparedSubagentLaunch,
	launch: CoordinatedSubagentLaunch,
	id: string,
	startTime: number,
	child: BackgroundChildProcess,
	runtime: BackgroundLaunchRuntime,
): RunningSubagent {
	return {
		id,
		name: params.name,
		task: params.task,
		title: getSubagentDisplayTitle(params),
		agent: params.agent,
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: resolveSubagentParentClosePolicy(prepared.agentDefs),
		blocking: params.blocking ?? false,
		async: resolveBackgroundAsyncFlag(params),
		autoExit: prepared.agentDefs?.autoExit ?? false,
		noSession: launch.noSession,
		reportContextUsage: resolveSubagentReportContextUsage(prepared.agentDefs),
		...resolveSubagentTimeoutState(prepared.agentDefs),
		childProcess: child,
		startTime,
		sessionFile: prepared.subagentSessionFile,
		launchEntryCount: launch.launchEntryCount,
		modelContextWindow: runtime.getContextWindow(prepared.effectiveModel),
		model: prepared.effectiveModel,
		modelRef: prepared.effectiveModelRef,
		launchMetadata: launch.launchMetadata,
		parentInbox: launch.envVars.PI_SUBAGENT_PARENT_INBOX,
		treeDirectory: launch.envVars.PI_SUBAGENT_TREE_DIR,
		worktree: runningChildWorktree(launch.worktree),
		worktreeFallback: launch.worktreeFallback,
	};
}

/**
 * Wait until the child process exists. A start failure (a missing command,
 * say) arrives as the child's first `error` event, not as an exception from
 * `spawn`, so a launch that must clean up after it waits for one or the other.
 */
function confirmSpawned(child: ChildProcess): Promise<void> {
	return new Promise((resolve, reject) => {
		const onSpawn = () => {
			child.off("error", onError);
			resolve();
		};

		const onError = (error: Error) => {
			child.off("spawn", onSpawn);
			reject(error);
		};

		child.once("spawn", onSpawn);
		child.once("error", onError);
	});
}

export async function launchBackgroundSubagentWithRuntime(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	runtime: BackgroundLaunchRuntime,
): Promise<RunningSubagent> {
	const id = Math.random().toString(16).slice(2, 10);
	const plan = await buildBackgroundLaunchPlan(params, ctx);
	const { launch, invocation, denyPatterns } = plan;
	const { prepared } = launch;

	const startTime = Date.now();
	stampTimeoutClock(launch.envVars, prepared.agentDefs, startTime);

	clearSubagentExitSidecar(prepared.subagentSessionFile);

	const cwd = launch.forcedCwd ?? prepared.runtimePaths.effectiveCwd ?? ctx.cwd;
	const parentClosePolicy = resolveSubagentParentClosePolicy(prepared.agentDefs);
	// The hosted terminal's output arrives after the record exists.
	let outputSink: ((tail: string) => void) | undefined;

	const { child, hosted } = await runDiscardingOnFailure(
		launch.worktree,
		async (): Promise<{ child: BackgroundChildProcess; hosted: HostedBackgroundOutcome | undefined }> => {
			const outcome = startHostedBackgroundChild({
				name: prepared.sessionTitle ?? params.name,
				invocation,
				cwd,
				envOverrides: launch.envVars,
				denyPatterns,
				parentClosePolicy,
				onOutput: (tail) => outputSink?.(tail),
			});

			if (outcome?.kind === "hosted") return { child: outcome.child, hosted: outcome };

			const started = spawn(invocation.command, invocation.args, {
				cwd,
				detached: true,
				stdio: parentClosePolicy === "continue" ? ["ignore", "ignore", "ignore"] : ["ignore", "pipe", "pipe"],
				env: getSubagentChildProcessEnv(invocation, launch.envVars, denyPatterns),
			});

			// A worktree launch still owns its provisional worktree until the process exists.
			if (launch.worktree) await confirmSpawned(started);

			return { child: started, hosted: outcome };
		},
	);

	child.unref();

	const running = buildBackgroundRunningRecord(params, prepared, launch, id, startTime, child, runtime);

	if (hosted?.kind === "hosted") running.hostedTerminal = hosted.terminal;

	if (hosted?.kind === "fallback") running.backgroundHostFallback = hosted.reason;
	// A terminal merges stdout and stderr, so its output stands for both tails.
	outputSink = (tail) => {
		running.stdoutTail = tail;
		running.stderrTail = tail;
	};

	child.stdout?.on("data", (chunk) => {
		running.stdoutTail = rememberTail(running.stdoutTail, chunk);
	});
	child.stderr?.on("data", (chunk) => {
		running.stderrTail = rememberTail(running.stderrTail, chunk);
	});

	return running;
}
