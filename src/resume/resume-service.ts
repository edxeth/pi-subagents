import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { clearSubagentTimeoutSidecar, readSubagentTimeoutSidecar } from "../child-run/timeout/timeout-sidecar.ts";
import type { ModelRegistryLike } from "../launch/child-launch-plan.ts";
import { getExtensionLaunchArgs } from "../launch/extensions.ts";
import { getPersistedPromptLaunchArgs, getPersistedSessionParityArgs } from "../launch/prep.ts";
import {
	claimSpawnWidthSlot,
	getSpawnWidthLimit,
	releaseSlots,
	releaseSpawnWidthSlotOnCompletion,
	spawnWidthRefusal,
	tryAcquireSlots,
} from "../launch/spawn-width.ts";
import { expandSubagentTask } from "../launch/task-expansion.ts";
import { clearSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { assertStoredPolicyValid, readSubagentLaunchMetadataEntries } from "../session/launch-metadata-reader.ts";
import { removeRunUsageFiles } from "../session/run-usage.ts";
import {
	readSubagentExtensionEntry,
	type ResumeMode,
	type StoredSubagentLaunchMetadata,
	writeSubagentLaunchMetadataEntry,
	writeSubagentModelStateEntries,
} from "../session/session-files.ts";
import { getEntryCount } from "../session/session.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import { keepFolderWorktreeForContinuedChild } from "../worktree/lifecycle/worktree-launch.ts";
import type { WorktreeResumeParent } from "../worktree/lifecycle/worktree-resume.ts";
import { deliverResumedBackground, deliverResumedInteractive } from "./resume-delivery.ts";
import { buildResumeEnvVars } from "./resume-env.ts";
import { mergeResumeInvocationMetadata, resolveResumeLaunchMetadataForInvocation } from "./resume-invocation.ts";
import {
	assertResumeAllowed,
	assertResumePaneAvailable,
	assertResumeSessionNotRunning,
	assertResumeTargetsEndedSession,
	type PaneAvailability,
	type RequestedSession,
	type ResumeRequester,
} from "./resume-refusals.ts";
import { buildResumedRunningRecord } from "./resume-running-record.ts";
import { resolveResumeSpawnAccess } from "./resume-spawn-access.ts";
import { claimResumeStart, seeRunningSession } from "./resume-starts.ts";
import { prepareResumedWorktree, startInResumedWorktree } from "./resume-worktree.ts";
import { getResumeCwd, resolveResumeLaunchMetadata, type ResumeLaunchMetadata } from "./resume.ts";

export interface ResumeServiceRuntime extends PaneAvailability {
	getShellReadyDelayMs(): number;
	watchBackgroundSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	getWatcherSignal(running: RunningSubagent, controller: AbortController): AbortSignal;
	startWidgetRefresh(): void;
	getContextWindow(model: string | undefined): number | undefined;
	runningSubagents: Map<string, RunningSubagent>;
	getParentSession?(): WorktreeResumeParent | undefined;
	modelRegistry?: ModelRegistryLike;
}

export interface ResumeSessionInput {
	requestedBy: ResumeRequester;
	sessionFile: string;
	trustedProjectCwd: string | null;
	hasUI: boolean;
	task?: string;
	name?: string;
	agent?: string;
	mode?: ResumeMode;
	model?: string;
	thinking?: string;
}

export async function resumeSubagentSession(requestedInput: ResumeSessionInput, runtime: ResumeServiceRuntime) {
	const input = { ...requestedInput, sessionFile: resolve(requestedInput.sessionFile) };
	assertResumeAllowed(input);

	const widthLimit = getSpawnWidthLimit();

	if (!tryAcquireSlots(1, widthLimit)) throw new Error(spawnWidthRefusal(1));

	let running: Awaited<ReturnType<typeof resumeSubagentSessionWithoutWidth>>;

	try {
		running = await resumeSubagentSessionWithoutWidth(input, runtime);
	} catch (error) {
		releaseSlots(1);
		throw error;
	}

	claimSpawnWidthSlot(running);
	running.completionPromise = releaseSpawnWidthSlotOnCompletion(running, running.completionPromise);

	return running;
}

function assertResumeSessionFileExists(sessionFile: string) {
	if (!existsSync(sessionFile)) {
		throw new Error(`Session file not found: ${sessionFile}`);
	}
}

function assertWorktreeRecordValid(sessionFile: string, ...entries: Array<StoredSubagentLaunchMetadata | undefined>) {
	if (!entries.some((entry) => entry?.invalidPolicyFields?.includes("worktree"))) return;

	throw new Error(
		`Cannot resume session ${sessionFile}: its stored child worktree record is malformed, so the folder the child runs in and the branch it hands back are unknown. Nothing was changed.`,
	);
}

function resolveResumeRecords(input: ResumeSessionInput) {
	const metadata = resolveResumeLaunchMetadata(input.sessionFile, input.mode);
	const launchMetadataEntries = readSubagentLaunchMetadataEntries(input.sessionFile);
	const launchMetadata = launchMetadataEntries[0];
	const latestLaunchMetadata = launchMetadataEntries[launchMetadataEntries.length - 1];

	assertWorktreeRecordValid(input.sessionFile, launchMetadata, latestLaunchMetadata);
	assertStoredPolicyValid(launchMetadata);
	assertStoredPolicyValid(latestLaunchMetadata);

	const invocationMetadataSource =
		launchMetadata && latestLaunchMetadata && latestLaunchMetadata !== launchMetadata
			? mergeResumeInvocationMetadata(launchMetadata, latestLaunchMetadata)
			: launchMetadata;

	return { metadata, launchMetadata, invocationMetadataSource };
}

function resolveResumeNames(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	metadata: ResumeLaunchMetadata,
	input: ResumeSessionInput,
) {
	const name = invocationMetadata?.name ?? metadata.name ?? input.name ?? "Resume";

	return { name, displayName: input.name ?? name };
}

function resumeSurfaceOwner(parent: WorktreeResumeParent | undefined) {
	return parent && { sessionId: parent.sessionId, title: parent.sessionTitle };
}

function clearResumeSidecars(sessionFile: string) {
	const entryCountBefore = getEntryCount(sessionFile);
	clearSubagentExitSidecar(sessionFile);
	const previousTimeout = readSubagentTimeoutSidecar(sessionFile);
	clearSubagentTimeoutSidecar(sessionFile);
	removeRunUsageFiles(sessionFile);

	return { entryCountBefore, previousTimeout };
}

function resolveSavedExtensions(invocationMetadata: StoredSubagentLaunchMetadata | undefined, sessionFile: string) {
	return invocationMetadata ? invocationMetadata.extensions : readSubagentExtensionEntry(sessionFile);
}

async function buildResumeLaunchArgs(options: {
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	savedExtensions: string[] | undefined;
	sessionFile: string;
	sessionMode: ResumeMode;
	narrowedSpawnBudget: number;
	task: string | undefined;
}) {
	const { invocationMetadata } = options;
	const spawningAllowed = options.narrowedSpawnBudget > 0;
	const unrecordedSession = invocationMetadata === undefined;
	const extensions = options.savedExtensions ?? (unrecordedSession ? [] : undefined);

	const parityArgs = [
		...getPersistedPromptLaunchArgs(invocationMetadata),
		...(await getPersistedSessionParityArgs(invocationMetadata, options.sessionMode, spawningAllowed)),
		...(unrecordedSession ? ["--no-approve"] : []),
	];

	const resumeCwd = getResumeCwd(invocationMetadata);

	const expandedTask = options.task
		? await expandSubagentTask(options.task, {
				enabled: invocationMetadata?.taskExpansion === "shell",
				cwd: resumeCwd ?? process.cwd(),
			})
		: undefined;

	return {
		extensionArgs: getExtensionLaunchArgs(extensions, spawningAllowed),
		parityArgs,
		resumeCwd,
		expandedTask,
	};
}

function persistResumeInvocationMetadata(sessionFile: string, invocationMetadata: StoredSubagentLaunchMetadata) {
	if (invocationMetadata.modelSource === "resume-override") {
		writeSubagentModelStateEntries(sessionFile, invocationMetadata);
	}

	writeSubagentLaunchMetadataEntry(sessionFile, invocationMetadata);
}

function watchResumedChild(runtime: ResumeServiceRuntime, running: RunningSubagent) {
	const watcherAbort = new AbortController();
	running.abortController = watcherAbort;
	runtime.runningSubagents.set(running.id, running);
	runtime.startWidgetRefresh();
	const signal = runtime.getWatcherSignal(running, watcherAbort);

	return Object.assign(running, {
		completionPromise:
			running.mode === "background"
				? runtime.watchBackgroundSubagent(running, signal)
				: runtime.watchSubagent(running, signal),
	});
}

function joinStartWarnings(earlier: string | undefined, warning: string) {
	return earlier ? `${earlier} ${warning}` : warning;
}

async function resumeSubagentSessionWithoutWidth(input: ResumeSessionInput, runtime: ResumeServiceRuntime) {
	assertResumeSessionFileExists(input.sessionFile);
	const claim = claimResumeStart(input.sessionFile);

	try {
		return await resumeClaimedSession(input, runtime, claim.requested);
	} finally {
		claim.release();
	}
}

async function resumeClaimedSession(
	input: ResumeSessionInput,
	runtime: ResumeServiceRuntime,
	requested: RequestedSession,
) {
	const { sessionFile } = input;
	const parent = runtime.getParentSession?.();

	assertResumeTargetsEndedSession(parent?.sessionFile, requested);

	const { metadata, launchMetadata, invocationMetadataSource } = resolveResumeRecords(input);

	const requestedMetadata = resolveResumeLaunchMetadataForInvocation(
		invocationMetadataSource,
		input.model,
		input.thinking,
		runtime.modelRegistry,
	);

	const agent = metadata.agent ?? input.agent;

	const { narrowedSpawnBudget, resumeSpawnEnv } = resolveResumeSpawnAccess(
		agent,
		launchMetadata,
		input.trustedProjectCwd,
	);

	const { name, displayName } = resolveResumeNames(requestedMetadata, metadata, input);

	assertResumePaneAvailable(metadata.mode, input.hasUI, agent ?? displayName, runtime);
	assertResumeSessionNotRunning(runtime.runningSubagents, requested);

	const prepared = await prepareResumedWorktree(sessionFile, requestedMetadata, parent);
	const { worktree } = prepared;
	const recordChanged = prepared.invocationMetadata !== invocationMetadataSource;

	const autoExit =
		metadata.mode === "background" || (prepared.invocationMetadata?.autoExit ?? metadata.autoExit ?? true);

	const invocationMetadata =
		metadata.mode === "background" && prepared.invocationMetadata
			? { ...prepared.invocationMetadata, autoExit }
			: prepared.invocationMetadata;

	const running = await startInResumedWorktree(worktree, async (deliverChild) => {
		const { entryCountBefore, previousTimeout } = clearResumeSidecars(sessionFile);
		const savedExtensions = resolveSavedExtensions(invocationMetadata, sessionFile);

		const { extensionArgs, parityArgs, resumeCwd, expandedTask } = await buildResumeLaunchArgs({
			invocationMetadata,
			savedExtensions,
			sessionFile,
			sessionMode: metadata.mode,
			narrowedSpawnBudget,
			task: input.task,
		});

		const envPlan = buildResumeEnvVars({
			sessionFile,
			name,
			invocationMetadata,
			launchMetadata,
			savedExtensions,
			resumeSpawnEnv,
			previousTimeout,
			resumedAgent: agent,
			resumedAutoExit: autoExit,
			parentSessionFile: parent?.sessionFile,
		});

		const resumed = buildResumedRunningRecord({
			sessionFile,
			task: input.task,
			name,
			agent,
			metadata,
			invocationMetadata,
			autoExit,
			previousTimeout,
			entryCountBefore,
			envPlan,
			modelContextWindow: runtime.getContextWindow(invocationMetadata?.model),
			worktree: worktree?.worktree,
			surfaceOwner: resumeSurfaceOwner(parent),
		});

		const delivery = {
			running: resumed,
			sessionFile,
			name,
			invocationMetadata,
			resumeEnvVars: envPlan.envVars,
			resumeCwd,
			expandedTask,
			extensionArgs,
			parityArgs,
		};

		await keepFolderWorktreeForContinuedChild({
			name,
			cwd: resumeCwd ?? process.cwd(),
			parentClosePolicy: resumed.parentClosePolicy,
		});
		await deliverChild(() =>
			resumed.mode === "background"
				? deliverResumedBackground(delivery)
				: deliverResumedInteractive({ ...delivery, runtime, displayName }),
		);

		return resumed;
	});

	if (recordChanged && invocationMetadata) {
		try {
			persistResumeInvocationMetadata(sessionFile, invocationMetadata);
		} catch (error) {
			running.startWarning = joinStartWarnings(
				running.startWarning,
				`Saving the launch record of this resume in ${sessionFile} failed after the child started (${error instanceof Error ? error.message : String(error)}). The child runs and is tracked, but a later resume starts from the earlier launch record.`,
			);
		}
	}

	seeRunningSession(running);

	return watchResumedChild(runtime, running);
}
