import { agentTag } from "../agents/agent-tag.ts";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getExtensionLaunchArgs, getPersistedPromptLaunchArgs, getPersistedSessionParityArgs } from "../launch/prep.ts";
import { getResumeCwd, resolveResumeLaunchMetadata, type ResumeLaunchMetadata } from "./resume.ts";
import { expandSubagentTask } from "../launch/task-expansion.ts";
import { keepFolderWorktreeForContinuedChild } from "../worktree/lifecycle/worktree-launch.ts";
import { herdrAppRequiredMessage, muxSetupHint } from "../mux.ts";
import { mergeResumeInvocationMetadata, resolveResumeLaunchMetadataForInvocation } from "./resume-invocation.ts";
import { clearSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { assertStoredPolicyValid, readSubagentLaunchMetadataEntries } from "../session/launch-metadata-reader.ts";
import { clearSubagentTimeoutSidecar, readSubagentTimeoutSidecar } from "../child-run/timeout/timeout-sidecar.ts";
import { getEntryCount } from "../session/session.ts";
import { removeRunUsageFiles, runUsageFilesOf } from "../session/run-usage.ts";
import {
	isResumeMode,
	readSubagentExtensionEntry,
	type ResumeMode,
	type StoredSubagentLaunchMetadata,
	writeSubagentLaunchMetadataEntry,
	writeSubagentModelStateEntries,
} from "../session/session-files.ts";
import { parseSpawnEnv } from "../launch/spawn-policy.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import { assertNotVerifierAttemptSession } from "../vf/run/attempt-session.ts";
import { buildResumeEnvVars } from "./resume-env.ts";
import { buildResumedRunningRecord } from "./resume-running-record.ts";
import { claimResumeStart, matchSessionFile, seeRunningSession, type SessionMatch } from "./resume-starts.ts";
import { ChildNotStartedError, deliverResumedBackground, deliverResumedInteractive } from "./resume-delivery.ts";
import {
	loadResumeTargetDefaults,
	resolveResumeSpawnAccess,
	resolveResumeTargetAgent,
	resolveResumeTargetCwd,
} from "./resume-target.ts";
import {
	type PreparedWorktreeResume,
	prepareWorktreeResume,
	type WorktreeResumeParent,
} from "../worktree/lifecycle/worktree-resume.ts";
import {
	claimSpawnWidthSlot,
	getSpawnWidthLimit,
	releaseSlots,
	releaseSpawnWidthSlot,
	releaseSpawnWidthSlotOnCompletion,
	spawnWidthRefusal,
	tryAcquireSlots,
} from "../launch/spawn-width.ts";

export interface ResumeServiceRuntime {
	getShellReadyDelayMs(): number;
	isMuxAvailable(): boolean;
	isHerdrAppSetup(): boolean;
	watchBackgroundSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	getWatcherSignal(running: RunningSubagent, controller: AbortController): AbortSignal;
	startWidgetRefresh(): void;
	getContextWindow(model: string | undefined): number | undefined;
	runningSubagents: Map<string, RunningSubagent>;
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
	trustedProjectCwd: string | null;
	hasUI: boolean;
	task?: string;
	name?: string;
	agent?: string;
	mode?: "interactive" | "background";
	model?: string;
	thinking?: string;
}

export async function resumeSubagentSession(requestedInput: ResumeSessionInput, runtime: ResumeServiceRuntime) {
	const input = { ...requestedInput, sessionFile: resolve(requestedInput.sessionFile) };
	assertNotVerifierAttemptSession(input.sessionFile, process.cwd());
	const verifiedRunDir = process.env.PI_SUBAGENT_VF_RUN_DIR;

	if (verifiedRunDir && verifiedRunDir.trim()) {
		throw new Error(
			`Session ${input.sessionFile} cannot be resumed from an attempt of the llm-as-a-verifier run in ${verifiedRunDir}; ` +
				"attempts do not resume sessions. Start a new launch of the agent for follow-up work.",
		);
	}

	const widthLimit = getSpawnWidthLimit();

	if (!tryAcquireSlots(1, widthLimit)) throw new Error(spawnWidthRefusal(1, widthLimit));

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

function assertResumePolicyEntriesValid(
	first: StoredSubagentLaunchMetadata | undefined,
	latest: StoredSubagentLaunchMetadata | undefined,
) {
	assertStoredPolicyValid(first);
	assertStoredPolicyValid(latest);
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

function assertResumePaneAvailable(
	metadata: ResumeLaunchMetadata,
	input: Pick<ResumeSessionInput, "hasUI">,
	agentName: string,
	runtime: Pick<ResumeServiceRuntime, "isMuxAvailable" | "isHerdrAppSetup">,
) {
	if (metadata.mode !== "interactive") return;

	if (input.hasUI) {
		if (!runtime.isHerdrAppSetup()) throw new Error(herdrAppRequiredMessage([agentName]));

		return;
	}

	if (!runtime.isMuxAvailable()) {
		throw new Error(`Interactive subagents need a herdr-core terminal. ${muxSetupHint()}`);
	}
}

type RequestedSession = Parameters<typeof matchSessionFile>[0];

function unknownMatchRefusal(requested: RequestedSession, other: string, owner: string, match: SessionMatch) {
	if (match.kind !== "unknown") return undefined;

	return (
		`Cannot resume session ${requested.path}: whether it is the session file ${other} of ${owner} is unknown, because that file cannot be checked (${match.reason}). ` +
		"Resuming it could start a second child on one session, so nothing was started."
	);
}

function assertResumeSessionNotRunning(runtime: ResumeServiceRuntime, requested: RequestedSession) {
	for (const existing of runtime.runningSubagents.values()) {
		if (!existing.sessionFile) continue;
		const match = matchSessionFile(requested, existing.sessionFile);
		const owner = `the running child "${existing.name}" with id ${existing.id}`;
		const unknown = unknownMatchRefusal(requested, existing.sessionFile, owner, match);

		if (unknown) throw new Error(`${unknown} Use subagent_kill first or wait for it to complete.`);

		if (match.kind === "same") {
			throw new Error(
				`Session "${existing.name}" ${agentTag(existing.agent ?? "subagent")} is already running with id ${existing.id}. ` +
					"Use subagent_kill first or wait for it to complete.",
			);
		}
	}
}

function assertResumeTargetsEndedSession(parent: WorktreeResumeParent | undefined, requested: RequestedSession) {
	if (!parent?.sessionFile) return;
	const match = matchSessionFile(requested, parent.sessionFile);
	const unknown = unknownMatchRefusal(requested, parent.sessionFile, "this session itself", match);

	if (unknown) throw new Error(unknown);

	if (match.kind === "same") {
		throw new Error(
			`Session ${requested.path} is this session itself, and its process is still running. Launch a subagent for the work instead.`,
		);
	}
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
	const subagentDonePath = join(dirname(fileURLToPath(import.meta.url)), "..", "child", "subagent-done.ts");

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

function persistResumeInvocationMetadata(options: {
	sessionFile: string;
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	invocationMetadataSource: StoredSubagentLaunchMetadata | undefined;
	resumedInvocationMetadata: StoredSubagentLaunchMetadata | undefined;
}) {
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
) {
	running.abortController = watcherAbort;
	runtime.runningSubagents.set(running.id, running);
	runtime.startWidgetRefresh();
	running.completionPromise =
		mode === "background"
			? runtime.watchBackgroundSubagent(running, runtime.getWatcherSignal(running, watcherAbort))
			: runtime.watchSubagent(running, runtime.getWatcherSignal(running, watcherAbort));
}

async function prepareResumedWorktree(
	input: ResumeSessionInput,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	resumedInvocationMetadata: StoredSubagentLaunchMetadata | undefined,
	parent: WorktreeResumeParent | undefined,
) {
	const metadata = invocationMetadata?.worktree;

	if (!invocationMetadata || !metadata) return { invocationMetadata, resumedInvocationMetadata, worktree: undefined };

	const worktree = await prepareWorktreeResume({
		sessionFile: input.sessionFile,
		metadata,
		agent: invocationMetadata.agent,
		parent,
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

class ChildMayHaveStartedError extends Error {}

function joinStartWarnings(earlier: string | undefined, warning: string) {
	return earlier ? `${earlier} ${warning}` : warning;
}

async function untilChildStarts<T>(worktree: PreparedWorktreeResume | undefined, steps: () => Promise<T>) {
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

async function startResumedChild(worktree: PreparedWorktreeResume | undefined, deliver: () => Promise<void>) {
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
	const parent = runtime.getParentSession?.();

	assertResumeTargetsEndedSession(parent, requested);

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

	const targetAgent = resolveResumeTargetAgent(records.launchMetadata, records.metadata, input);
	const targetCwd = resolveResumeTargetCwd(records);
	const targetDefs = loadResumeTargetDefaults(targetAgent, targetCwd, input.trustedProjectCwd);

	const callerEnv = parseSpawnEnv(process.env);

	const { narrowedSpawnBudget, resumeSpawnEnv } = resolveResumeSpawnAccess(
		callerEnv,
		targetAgent,
		targetDefs,
		records.launchMetadata,
	);

	const { name, displayName } = resolveResumeNames(requestedMetadata, records.metadata, input);

	assertResumePaneAvailable(records.metadata, input, targetAgent ?? displayName, runtime);
	assertResumeSessionNotRunning(runtime, requested);

	const { invocationMetadata, resumedInvocationMetadata, worktree } = await prepareResumedWorktree(
		input,
		requestedMetadata,
		requestedState.resumedInvocationMetadata,
		parent,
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
			parentSessionFile: parent?.sessionFile,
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
			runUsageFiles: runUsageFilesOf(resumeEnvVars),
			surfaceOwner: resumeSurfaceOwner(parent),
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

		await keepFolderWorktreeForContinuedChild({
			name,
			cwd: resumeCwd ?? process.cwd(),
			parentClosePolicy: resumed.parentClosePolicy,
		});
		await startResumedChild(worktree, () =>
			records.metadata.mode === "background"
				? deliverResumedBackground(delivery)
				: deliverResumedInteractive({ ...delivery, runtime, displayName }),
		);

		return resumed;
	});

	try {
		persistResumeInvocationMetadata({
			sessionFile: input.sessionFile,
			invocationMetadata,
			invocationMetadataSource: records.invocationMetadataSource,
			resumedInvocationMetadata,
		});
	} catch (error) {
		running.startWarning = joinStartWarnings(
			running.startWarning,
			`Saving the launch record of this resume in ${input.sessionFile} failed after the child started (${error instanceof Error ? error.message : String(error)}). The child runs and is tracked, but a later resume starts from the earlier launch record.`,
		);
	}

	seeRunningSession(running);
	registerResumeWatcher(runtime, running, records.metadata.mode, new AbortController());

	return running;
}
