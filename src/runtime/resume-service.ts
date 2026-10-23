import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentDefaults as loadAgentDefaultsFromDefinitions } from "../agents/definitions.ts";
import { resolveSubagentTimeoutState } from "../launch/policy.ts";
import { getExtensionLaunchArgs, getPersistedPromptLaunchArgs, getPersistedSessionParityArgs } from "../launch/prep.ts";
import { getResumeCwd, resolveResumeLaunchMetadata, type ResumeLaunchMetadata } from "../launch/resume.ts";
import { expandSubagentTask } from "../launch/task-expansion.ts";
import { resolveSubagentCwd } from "../launch/runtime-paths.ts";
import { muxSetupHint } from "../mux.ts";
import { mergeResumeInvocationMetadata, resolveResumeLaunchMetadataForInvocation } from "./resume-invocation.ts";
import { clearSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { assertStoredPolicyValid, readSubagentLaunchMetadataEntries } from "../session/launch-metadata-reader.ts";
import { clearSubagentTimeoutSidecar, readSubagentTimeoutSidecar } from "../session/timeout-sidecar.ts";
import { getEntryCount } from "../session/session.ts";
import {
	isResumeMode,
	readSubagentExtensionEntry,
	type ResumeMode,
	type StoredSubagentLaunchMetadata,
	writeSubagentLaunchMetadataEntry,
	writeSubagentModelStateEntries,
} from "../session/session-files.ts";
import { buildResumeSpawnEnv, narrowSpawnBudget, parseSpawnEnv, resolveSpawnPolicy } from "../spawn/policy.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import { buildResumeEnvVars } from "./resume-env.ts";
import { deliverResumedBackground, deliverResumedInteractive } from "./resume-delivery.ts";
import {
	claimSpawnWidthSlot,
	getLiveSlotCount,
	getSpawnWidthLimit,
	releaseSlots,
	releaseSpawnWidthSlot,
	releaseSpawnWidthSlotOnCompletion,
	tryAcquireSlots,
} from "./spawn-width.ts";

export interface ResumeServiceRuntime {
	getShellReadyDelayMs(): number;
	isMuxAvailable(): boolean;
	watchBackgroundSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	getWatcherSignal(running: RunningSubagent, controller: AbortController): AbortSignal;
	startWidgetRefresh(): void;
	getContextWindow(model: string | undefined): number | undefined;
	runningSubagents: Map<string, RunningSubagent>;
	modelRegistry?: {
		getAvailable(): Array<{
			provider: string;
			id: string;
			reasoning?: boolean;
			thinkingLevelMap?: Record<string, string | null | undefined>;
		}>;
	};
}

export interface ResumeSessionInput {
	sessionFile: string;
	task?: string;
	name?: string;
	agent?: string;
	mode?: "interactive" | "background";
	model?: string;
	thinking?: string;
}

/**
 * Shared resume logic used by both the LLM subagent_resume tool and the
 * /subagents TUI overlay. Handles validation, deduplication, environment
 * setup, process/pane spawning, and runtime registration.
 *
 * Callers must:
 * 1. Call wireSubagentSteerBack(pi, running, running.completionPromise!)
 * 2. Handle the result (await or return to user) as appropriate
 */
export async function resumeSubagentSession(
	input: ResumeSessionInput,
	runtime: ResumeServiceRuntime,
): Promise<RunningSubagent> {
	// Verified fan-out candidates are non-resumable (SPEC): their run is
	// finalized and their worktree workspace is deleted after selection, so a
	// resume would resurrect a session whose cwd no longer exists. Follow-up
	// work starts a fresh launch against the updated source tree.
	const verifiedRunDir = process.env.PI_SUBAGENT_VF_RUN_DIR;

	if (verifiedRunDir && verifiedRunDir.trim()) {
		throw new Error(
			`Session ${input.sessionFile} was one finished attempt of an llm-as-a-verifier run; ` +
				"its worktree was removed after selection, so it cannot be resumed. " +
				"Start a new launch of the agent for follow-up work.",
		);
	}

	const widthLimit = getSpawnWidthLimit();

	if (!tryAcquireSlots(1, widthLimit)) {
		throw new Error(
			`Spawn width limit reached (${getLiveSlotCount()}/${widthLimit} slots busy). Wait for a running subagent to finish, or use subagent_kill to free a slot. Interactive children with auto-exit: false keep their slot until the pane closes.`,
		);
	}

	let claimedRunning: RunningSubagent | undefined;

	try {
		const running = await resumeSubagentSessionWithoutWidth(input, runtime);
		claimSpawnWidthSlot(running);
		claimedRunning = running;

		if (running.completionPromise) {
			running.completionPromise = releaseSpawnWidthSlotOnCompletion(running, running.completionPromise);
		}

		return running;
	} catch (error) {
		if (claimedRunning) releaseSpawnWidthSlot(claimedRunning);
		else releaseSlots(1);
		throw error;
	}
}

/**
 * Migration-added resume policy guard. Both records shape the launch: the
 * first owns the grants, the latest carries invocation changes. Refuse
 * before any side effect when either holds an execution-policy field that
 * could not be decoded. Order matters: grants first, invocation second.
 */
function assertResumePolicyEntriesValid(
	first: StoredSubagentLaunchMetadata | undefined,
	latest: StoredSubagentLaunchMetadata | undefined,
): void {
	assertStoredPolicyValid(first);
	assertStoredPolicyValid(latest);
}

function assertResumeSessionFileExists(sessionFile: string): void {
	if (!existsSync(sessionFile)) {
		throw new Error(`Session file not found: ${sessionFile}`);
	}
}

/**
 * Select the records that shape the launch, validating both before anything
 * is merged: the first owns the grants, the latest carries invocation changes.
 */
function resolveResumeRecords(input: ResumeSessionInput, explicitMode: "interactive" | "background" | undefined) {
	const metadata = resolveResumeLaunchMetadata(input.sessionFile, explicitMode);
	const launchMetadataEntries = readSubagentLaunchMetadataEntries(input.sessionFile);
	const launchMetadata = launchMetadataEntries[0];
	const latestLaunchMetadata = launchMetadataEntries[launchMetadataEntries.length - 1];

	assertResumePolicyEntriesValid(launchMetadata, latestLaunchMetadata);

	// Ticket 07 implements decision 10; until then a worktree child is refused before any side effect.
	if (launchMetadata?.worktree || latestLaunchMetadata?.worktree) {
		throw new Error(
			`Session ${input.sessionFile} ran in a child worktree; resuming worktree children is not supported yet.`,
		);
	}

	const invocationMetadataSource =
		launchMetadata && latestLaunchMetadata && latestLaunchMetadata !== launchMetadata
			? mergeResumeInvocationMetadata(launchMetadata, latestLaunchMetadata)
			: launchMetadata;

	return { metadata, launchMetadata, invocationMetadataSource };
}

function resolveResumeInvocationState(
	metadata: ResumeLaunchMetadata,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	const resumedAutoExit =
		metadata.mode === "background" ? true : (invocationMetadata?.autoExit ?? metadata.autoExit ?? true);

	const resumedInvocationMetadata =
		metadata.mode === "background" && invocationMetadata
			? { ...invocationMetadata, autoExit: resumedAutoExit }
			: invocationMetadata;

	return { resumedAutoExit, resumedInvocationMetadata };
}

function resolveResumeTargetAgent(
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	metadata: ResumeLaunchMetadata,
	input: ResumeSessionInput,
): string | undefined {
	return launchMetadata?.agent ?? metadata.agent ?? input.agent;
}

function resolveResumeTargetCwd(records: {
	launchMetadata: StoredSubagentLaunchMetadata | undefined;
	invocationMetadataSource: StoredSubagentLaunchMetadata | undefined;
}): string {
	return records.launchMetadata?.cwd ?? records.invocationMetadataSource?.cwd ?? process.cwd();
}

function loadResumeTargetDefaults(targetAgent: string | undefined, targetCwd: string) {
	return targetAgent ? loadAgentDefaultsFromDefinitions(targetAgent, undefined, targetCwd, resolveSubagentCwd) : null;
}

/**
 * Migration-added spawn policy gate: the caller's budget and the persisted
 * record decide whether this resume may launch at all. Throws fail-closed
 * before any side effect.
 */
function resolveResumeTargetSpawning(launchMetadata: StoredSubagentLaunchMetadata | undefined) {
	return launchMetadata?.spawnableAgents === true ? true : (launchMetadata?.spawnableAgents ?? false);
}

function buildResumeSpawnPolicyInput(
	callerEnv: ReturnType<typeof parseSpawnEnv>,
	targetAgent: string | undefined,
	targetDefs: ReturnType<typeof loadResumeTargetDefaults>,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	return {
		callerAgent: callerEnv.callerAgent,
		targetAgent: targetAgent ?? "",
		callerBudget: callerEnv.callerBudget,
		callerSpawnable: callerEnv.callerSpawnable,
		targetSpawning: resolveResumeTargetSpawning(launchMetadata),
		targetSpawnDepth: launchMetadata?.spawnBudget ?? 0,
		targetSpawnWidth: targetDefs?.spawnWidth,
		targetVisibleTo: targetDefs?.visibleTo ?? ["all"],
		envDepthCeiling: callerEnv.envDepthCeiling,
		envWidthCeiling: callerEnv.envWidthCeiling,
	};
}

function resolveResumeSpawnPolicy(
	callerEnv: ReturnType<typeof parseSpawnEnv>,
	targetAgent: string | undefined,
	targetDefs: ReturnType<typeof loadResumeTargetDefaults>,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	const spawnPolicy = resolveSpawnPolicy(
		buildResumeSpawnPolicyInput(callerEnv, targetAgent, targetDefs, launchMetadata),
	);

	if (!spawnPolicy.allowed) {
		throw new Error(`Error: ${spawnPolicy.reason ?? "Spawn policy denied this target."}`);
	}

	return spawnPolicy;
}

function resolveResumeSpawnAccess(
	callerEnv: ReturnType<typeof parseSpawnEnv>,
	targetAgent: string | undefined,
	targetDefs: ReturnType<typeof loadResumeTargetDefaults>,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	const spawnPolicy = resolveResumeSpawnPolicy(callerEnv, targetAgent, targetDefs, launchMetadata);
	const narrowedSpawnBudget = narrowSpawnBudget(launchMetadata, callerEnv.callerBudget, callerEnv.envDepthCeiling);
	const resumeSpawnEnv = buildResumeSpawnEnv(launchMetadata, narrowedSpawnBudget, spawnPolicy.effectiveWidth);

	return { narrowedSpawnBudget, resumeSpawnEnv };
}

function resolveResumeNames(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	metadata: ResumeLaunchMetadata,
	input: ResumeSessionInput,
) {
	const name = invocationMetadata?.name ?? metadata.name ?? input.name ?? "Resume";

	return { name, displayName: input.name ?? name };
}

function assertResumeMuxAvailable(
	metadata: ResumeLaunchMetadata,
	runtime: Pick<ResumeServiceRuntime, "isMuxAvailable">,
): void {
	if (metadata.mode === "interactive" && !runtime.isMuxAvailable()) {
		throw new Error(`Subagents require a supported terminal multiplexer. ${muxSetupHint()}`);
	}
}

/** Guard: reject duplicate resume of the same session file. */
function assertResumeSessionNotRunning(runtime: ResumeServiceRuntime, sessionFile: string): void {
	const normalizedFile = resolve(sessionFile);

	for (const existing of runtime.runningSubagents.values()) {
		if (existing.sessionFile && resolve(existing.sessionFile) === normalizedFile) {
			throw new Error(
				`Session "${existing.name}" (${existing.agent ?? "subagent"}) is already running with id ${existing.id}. ` +
					"Use subagent_kill first or wait for it to complete.",
			);
		}
	}
}

/**
 * Read and clear the previous run's leftovers before launching. The previous
 * verdict is read before clearing it: it carries the budgets the killed run
 * was under, which is the only record for a session mode that never persisted
 * launch metadata. Clearing the verdict is what lets a resumed run that
 * finishes cleanly release a session an earlier timeout had flagged, while a
 * resumed run that times out again writes a fresh one.
 */
function clearResumeSidecars(sessionFile: string) {
	const entryCountBefore = getEntryCount(sessionFile);
	clearSubagentExitSidecar(sessionFile);
	const previousTimeout = readSubagentTimeoutSidecar(sessionFile);
	clearSubagentTimeoutSidecar(sessionFile);

	return { entryCountBefore, previousTimeout };
}

function resolveSavedExtensions(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	sessionFile: string,
): string[] | undefined {
	return invocationMetadata ? invocationMetadata.extensions : readSubagentExtensionEntry(sessionFile);
}

async function buildResumeLaunchArgs(options: {
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	savedExtensions: string[] | undefined;
	sessionFile: string;
	sessionMode: ResumeMode;
	narrowedSpawnBudget: number;
	task: string | undefined;
}): Promise<{
	extensionArgs: string[];
	parityArgs: string[];
	resumeCwd: string | undefined;
	expandedTask: string | undefined;
}> {
	const subagentDonePath = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "subagent-done.ts");

	const extensionArgs =
		options.invocationMetadata !== undefined || options.savedExtensions !== undefined
			? getExtensionLaunchArgs(options.savedExtensions, subagentDonePath, options.narrowedSpawnBudget > 0)
			: ["--no-extensions", "-e", subagentDonePath];

	const parityArgs = [
		...getPersistedPromptLaunchArgs(options.invocationMetadata),
		...(await getPersistedSessionParityArgs(
			options.invocationMetadata,
			options.sessionMode,
			options.narrowedSpawnBudget > 0,
		)),
		...(options.invocationMetadata ? [] : ["--no-approve"]),
	];

	const resumeCwd = getResumeCwd(options.invocationMetadata);

	const expandedTask = options.task
		? await expandSubagentTask(options.task, {
				enabled: options.invocationMetadata?.taskExpansion === "shell",
				cwd: resumeCwd ?? process.cwd(),
			})
		: undefined;

	return { extensionArgs, parityArgs, resumeCwd, expandedTask };
}

function resolveResumeTimeoutPolicy(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	previousTimeout: ReturnType<typeof readSubagentTimeoutSidecar>,
	resumedTimeout: number | undefined,
	resumedIdleTimeout: number | undefined,
) {
	return resolveSubagentTimeoutState({
		timeout: resumedTimeout,
		idleTimeout: resumedIdleTimeout,
		timeoutWarnThreshold: invocationMetadata?.timeoutWarnThreshold,
		onTimeout: invocationMetadata?.onTimeout ?? (previousTimeout?.blocksResume ? "block-resume" : undefined),
	});
}

function resolveResumeParentClosePolicy(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	metadata: ResumeLaunchMetadata,
) {
	return invocationMetadata?.parentClosePolicy ?? metadata.parentClosePolicy ?? "terminate";
}

function resolveResumeAsyncState(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	metadata: ResumeLaunchMetadata,
) {
	const resumedAsync = invocationMetadata?.async ?? metadata.async ?? true;

	return { resumedAsync, blocking: !resumedAsync };
}

function buildResumedRunningRecord(options: {
	sessionFile: string;
	task: string | undefined;
	name: string;
	resumedAgent: string | undefined;
	metadata: ResumeLaunchMetadata;
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	resumedInvocationMetadata: StoredSubagentLaunchMetadata | undefined;
	resumedAutoExit: boolean;
	resumedTimeout: number | undefined;
	resumedIdleTimeout: number | undefined;
	previousTimeout: ReturnType<typeof readSubagentTimeoutSidecar>;
	entryCountBefore: number;
	resumeStartTime: number;
	runtime: ResumeServiceRuntime;
}): RunningSubagent {
	const { invocationMetadata, metadata, runtime } = options;
	const { resumedAsync, blocking } = resolveResumeAsyncState(invocationMetadata, metadata);

	return {
		id: Math.random().toString(16).slice(2, 10),
		name: options.name,
		task: options.task ?? "resumed session",
		agent: options.resumedAgent,
		mode: metadata.mode,
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: resolveResumeParentClosePolicy(invocationMetadata, metadata),
		async: resumedAsync,
		blocking,
		autoExit: options.resumedAutoExit,
		reportContextUsage: invocationMetadata?.reportContextUsage ?? true,
		...resolveResumeTimeoutPolicy(
			invocationMetadata,
			options.previousTimeout,
			options.resumedTimeout,
			options.resumedIdleTimeout,
		),
		startTime: options.resumeStartTime,
		sessionFile: options.sessionFile,
		launchEntryCount: options.entryCountBefore,
		modelContextWindow: runtime.getContextWindow(invocationMetadata?.model),
		model: invocationMetadata?.model,
		modelRef: invocationMetadata?.modelRef,
		launchMetadata: options.resumedInvocationMetadata,
	};
}

/**
 * Persist the applied invocation override so later resumes inherit it: model
 * overrides as model-state entries, auto-exit corrections as launch metadata.
 */
function persistResumeInvocationMetadata(options: {
	sessionFile: string;
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	invocationMetadataSource: StoredSubagentLaunchMetadata | undefined;
	resumedInvocationMetadata: StoredSubagentLaunchMetadata | undefined;
}): void {
	if (!options.invocationMetadata || options.invocationMetadata === options.invocationMetadataSource) return;

	if (options.invocationMetadata.modelSource === "resume-override") {
		writeSubagentModelStateEntries(options.sessionFile, options.invocationMetadata);
	}

	if (options.resumedInvocationMetadata) {
		writeSubagentLaunchMetadataEntry(options.sessionFile, options.resumedInvocationMetadata);
	}
}

function registerResumeWatcher(
	runtime: ResumeServiceRuntime,
	running: RunningSubagent,
	mode: string,
	watcherAbort: AbortController,
): void {
	running.abortController = watcherAbort;
	runtime.runningSubagents.set(running.id, running);
	runtime.startWidgetRefresh();
	running.completionPromise =
		mode === "background"
			? runtime.watchBackgroundSubagent(running, runtime.getWatcherSignal(running, watcherAbort))
			: runtime.watchSubagent(running, runtime.getWatcherSignal(running, watcherAbort));
}

async function resumeSubagentSessionWithoutWidth(
	input: ResumeSessionInput,
	runtime: ResumeServiceRuntime,
): Promise<RunningSubagent> {
	assertResumeSessionFileExists(input.sessionFile);

	const explicitMode = isResumeMode(input.mode) ? input.mode : undefined;
	const records = resolveResumeRecords(input, explicitMode);

	const invocationMetadata = resolveResumeLaunchMetadataForInvocation(
		records.invocationMetadataSource,
		input.model,
		input.thinking,
		runtime.modelRegistry,
	);

	const { resumedAutoExit, resumedInvocationMetadata } = resolveResumeInvocationState(
		records.metadata,
		invocationMetadata,
	);

	const targetAgent = resolveResumeTargetAgent(records.launchMetadata, records.metadata, input);
	const targetCwd = resolveResumeTargetCwd(records);
	const targetDefs = loadResumeTargetDefaults(targetAgent, targetCwd);

	const callerEnv = parseSpawnEnv(process.env);

	const { narrowedSpawnBudget, resumeSpawnEnv } = resolveResumeSpawnAccess(
		callerEnv,
		targetAgent,
		targetDefs,
		records.launchMetadata,
	);

	const { name, displayName } = resolveResumeNames(invocationMetadata, records.metadata, input);

	assertResumeMuxAvailable(records.metadata, runtime);
	assertResumeSessionNotRunning(runtime, input.sessionFile);

	const { entryCountBefore, previousTimeout } = clearResumeSidecars(input.sessionFile);
	const savedExtensions = resolveSavedExtensions(invocationMetadata, input.sessionFile);

	const { extensionArgs, parityArgs, resumeCwd, expandedTask } = await buildResumeLaunchArgs({
		invocationMetadata,
		savedExtensions,
		sessionFile: input.sessionFile,
		sessionMode: records.metadata.mode,
		narrowedSpawnBudget,
		task: input.task,
	});

	const resumedAgent = invocationMetadata?.agent ?? records.metadata.agent ?? input.agent;

	const {
		envVars: resumeEnvVars,
		resumeStartTime,
		resumedTimeout,
		resumedIdleTimeout,
	} = buildResumeEnvVars({
		sessionFile: input.sessionFile,
		name,
		invocationMetadata,
		launchMetadata: records.launchMetadata,
		savedExtensions,
		resumeSpawnEnv,
		previousTimeout,
		resumedAgent,
		resumedAutoExit,
	});

	const running = buildResumedRunningRecord({
		sessionFile: input.sessionFile,
		task: input.task,
		name,
		resumedAgent,
		metadata: records.metadata,
		invocationMetadata,
		resumedInvocationMetadata,
		resumedAutoExit,
		resumedTimeout,
		resumedIdleTimeout,
		previousTimeout,
		entryCountBefore,
		resumeStartTime,
		runtime,
	});

	if (records.metadata.mode === "background") {
		deliverResumedBackground({
			running,
			sessionFile: input.sessionFile,
			name,
			invocationMetadata,
			resumeEnvVars,
			resumeCwd,
			expandedTask,
			extensionArgs,
			parityArgs,
		});
	} else {
		await deliverResumedInteractive({
			runtime,
			running,
			sessionFile: input.sessionFile,
			name,
			displayName,
			invocationMetadata,
			resumeEnvVars,
			resumeCwd,
			expandedTask,
			extensionArgs,
			parityArgs,
		});
	}

	persistResumeInvocationMetadata({
		sessionFile: input.sessionFile,
		invocationMetadata,
		invocationMetadataSource: records.invocationMetadataSource,
		resumedInvocationMetadata,
	});

	registerResumeWatcher(runtime, running, records.metadata.mode, new AbortController());

	return running;
}
