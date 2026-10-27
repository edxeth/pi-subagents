import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getExtensionLaunchArgs, getPersistedPromptLaunchArgs, getPersistedSessionParityArgs } from "../launch/prep.ts";
import { getResumeCwd, resolveResumeLaunchMetadata, type ResumeLaunchMetadata } from "../launch/resume.ts";
import { expandSubagentTask } from "../launch/task-expansion.ts";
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
import { parseSpawnEnv } from "../spawn/policy.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import { assertNotVerifierAttemptSession } from "../vf/run/attempt-session.ts";
import { buildResumeEnvVars } from "./resume-env.ts";
import { buildResumedRunningRecord } from "./resume-running-record.ts";
import { ChildNotStartedError, deliverResumedBackground, deliverResumedInteractive } from "./resume-delivery.ts";
import {
	loadResumeTargetDefaults,
	resolveResumeSpawnAccess,
	resolveResumeTargetAgent,
	resolveResumeTargetCwd,
} from "./resume-target.ts";
import { type PreparedWorktreeResume, prepareWorktreeResume, type WorktreeResumeParent } from "./worktree-resume.ts";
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
	/**
	 * The parent session that resumes: a worktree child's claim is taken with
	 * its id. Undefined before the parent's session started; a worktree resume
	 * then fails. Runtimes that never resume worktree children leave it out.
	 */
	getParentSession?(): WorktreeResumeParent | undefined;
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
	// Verifier attempt sessions are not resumable, whoever
	// asks: the target session names its run, or the project's run records list it.
	assertNotVerifierAttemptSession(input.sessionFile, process.cwd());
	// Second guard: an attempt process never resumes a session itself.
	const verifiedRunDir = process.env.PI_SUBAGENT_VF_RUN_DIR;

	if (verifiedRunDir && verifiedRunDir.trim()) {
		throw new Error(
			`Session ${input.sessionFile} cannot be resumed from an attempt of the llm-as-a-verifier run in ${verifiedRunDir}; ` +
				"attempts do not resume sessions. Start a new launch of the agent for follow-up work.",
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
 * A child worktree record that cannot be decoded leaves unknown where the
 * child runs and what it hands back to: refuse before any side effect.
 */
function assertWorktreeRecordValid(
	sessionFile: string,
	...entries: Array<StoredSubagentLaunchMetadata | undefined>
): void {
	if (!entries.some((entry) => entry?.invalidPolicyFields?.includes("worktree"))) return;

	throw new Error(
		`Cannot resume session ${sessionFile}: its stored child worktree record is malformed, so the folder the child runs in and the branch it hands back are unknown. Nothing was changed.`,
	);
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

	assertWorktreeRecordValid(input.sessionFile, launchMetadata, latestLaunchMetadata);
	assertResumePolicyEntriesValid(launchMetadata, latestLaunchMetadata);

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

/**
 * Bring back a worktree child's worktree under its claim, or
 * nothing for a child that runs in its source cwd. A new launch snapshot
 * changes the invocation metadata, which is then persisted.
 */
async function prepareResumedWorktree(
	input: ResumeSessionInput,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	resumedInvocationMetadata: StoredSubagentLaunchMetadata | undefined,
	runtime: ResumeServiceRuntime,
) {
	const metadata = invocationMetadata?.worktree;

	if (!invocationMetadata || !metadata) return { invocationMetadata, resumedInvocationMetadata, worktree: undefined };

	const worktree = await prepareWorktreeResume({
		sessionFile: input.sessionFile,
		metadata,
		agent: invocationMetadata.agent,
		parent: runtime.getParentSession?.(),
	});

	if (worktree.metadata.snapshotCommit === metadata.snapshotCommit) {
		return { invocationMetadata, resumedInvocationMetadata, worktree };
	}

	return {
		invocationMetadata: { ...invocationMetadata, worktree: worktree.metadata },
		resumedInvocationMetadata: resumedInvocationMetadata && {
			...resumedInvocationMetadata,
			worktree: worktree.metadata,
		},
		worktree,
	};
}

/**
 * A delivery failure after which the resumed child may run (the command may
 * have reached its pane). Its worktree is kept, never rolled back.
 */
class ChildMayHaveStartedError extends Error {}

/**
 * Run the steps up to the child's start. When one fails before any child can
 * have started, the worktree this resume prepared is rolled back; when the
 * child may have started, everything is kept and only the claim is released.
 */
async function untilChildStarts<T>(worktree: PreparedWorktreeResume | undefined, steps: () => Promise<T>): Promise<T> {
	try {
		return await steps();
	} catch (error) {
		if (!worktree) throw error;

		if (error instanceof ChildMayHaveStartedError) {
			await worktree.releaseAfterUncertainStart();

			throw error;
		}

		try {
			await worktree.abandon();
		} catch (cleanup) {
			const failure = cleanup instanceof Error ? cleanup.message : String(cleanup);

			// The message keeps the resume failure; the cause is the cleanup failure it hid.
			throw new Error(
				`${error instanceof Error ? error.message : String(error)}; giving the child worktree back also failed: ${failure}`,
				{
					cause: cleanup,
				},
			);
		}

		throw error;
	}
}

/**
 * Start the child, invalidating the identity of the worktree's last child
 * first (it was proven gone under the claim). A start that failed in a way
 * that proves no child ran stays a plain failure, which rolls the resume back
 * and puts that identity back. Any other delivery failure becomes
 * `ChildMayHaveStartedError`: the folder keeps no identity, so it is not
 * proven stopped (fail closed), and nothing is removed.
 */
async function startResumedChild(
	worktree: PreparedWorktreeResume | undefined,
	deliver: () => Promise<void>,
): Promise<void> {
	if (!worktree) return deliver();

	await worktree.invalidateChildIdentity();

	try {
		await deliver();
	} catch (error) {
		if (error instanceof ChildNotStartedError) throw error;

		const { worktreePath, branch } = worktree.worktree.record;
		const reason = error instanceof Error ? error.message : String(error);

		throw new ChildMayHaveStartedError(
			`${reason}; the resumed child may have started, so its worktree ${worktreePath}, the branch ${branch}, and the records in ${worktree.worktree.recordsFolder} are kept, not proven stopped, until the child records its identity`,
			{ cause: error },
		);
	}
}

async function resumeSubagentSessionWithoutWidth(
	input: ResumeSessionInput,
	runtime: ResumeServiceRuntime,
): Promise<RunningSubagent> {
	assertResumeSessionFileExists(input.sessionFile);

	const explicitMode = isResumeMode(input.mode) ? input.mode : undefined;
	const records = resolveResumeRecords(input, explicitMode);

	const requestedMetadata = resolveResumeLaunchMetadataForInvocation(
		records.invocationMetadataSource,
		input.model,
		input.thinking,
		runtime.modelRegistry,
	);

	const requestedState = resolveResumeInvocationState(records.metadata, requestedMetadata);
	const { resumedAutoExit } = requestedState;

	// Definitions resolve from the source cwd, also for a worktree child.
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

	const { name, displayName } = resolveResumeNames(requestedMetadata, records.metadata, input);

	assertResumeMuxAvailable(records.metadata, runtime);
	assertResumeSessionNotRunning(runtime, input.sessionFile);

	const { invocationMetadata, resumedInvocationMetadata, worktree } = await prepareResumedWorktree(
		input,
		requestedMetadata,
		requestedState.resumedInvocationMetadata,
		runtime,
	);

	const running = await untilChildStarts(worktree, async () => {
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
			parentSessionFile: runtime.getParentSession?.()?.sessionFile,
		});

		const resumed = buildResumedRunningRecord({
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
			worktree: worktree?.worktree,
			parentInbox: resumeEnvVars.PI_SUBAGENT_PARENT_INBOX,
			treeDirectory: resumeEnvVars.PI_SUBAGENT_TREE_DIR,
		});

		const delivery = {
			running: resumed,
			sessionFile: input.sessionFile,
			name,
			invocationMetadata,
			resumeEnvVars,
			resumeCwd,
			expandedTask,
			extensionArgs,
			parityArgs,
			confirmStart: worktree !== undefined,
		};

		await startResumedChild(worktree, () =>
			records.metadata.mode === "background"
				? deliverResumedBackground(delivery)
				: deliverResumedInteractive({ ...delivery, runtime, displayName }),
		);

		return resumed;
	});

	persistResumeInvocationMetadata({
		sessionFile: input.sessionFile,
		invocationMetadata,
		invocationMetadataSource: records.invocationMetadataSource,
		resumedInvocationMetadata,
	});

	registerResumeWatcher(runtime, running, records.metadata.mode, new AbortController());

	return running;
}
