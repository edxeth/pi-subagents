import { spawn, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchedAppendSystemPrompt } from "../../launch/append-system.ts";
import { childLaunchEnv, INHERITED, placeChildInSurface } from "../../launch/child-launch-env.ts";
import { launcherFacts } from "../../launch/launcher-facts.ts";
import { startHostedBackgroundChild } from "../../launch/process/background-host.ts";
import { endChildInput } from "../../launch/process/child-input.ts";
import { getPiInvocation, getSubagentChildProcessEnv } from "../../launch/process/child-command.ts";
import { resolveDenyEnvPatterns } from "../../launch/process/child-env.ts";
import { parseEnvString } from "../../launch/process/env.ts";
import {
	getExtensionLaunchArgs,
	getPersistedPromptLaunchArgs,
	getPersistedSessionParityArgs,
} from "../../launch/prep.ts";
import { writeResumeTaskArtifact } from "../../launch/prompt-artifacts.ts";
import { buildResumePiArgs, getResumeCwd } from "../../resume/resume.ts";
import { persistedUserAgentConfigDir } from "../../launch/process/runtime-paths.ts";
import { buildInteractiveShellCommand } from "../../launch/process/shell-command.ts";
import { childFolderWorktree, noOwnWorktree } from "../../worktree/lifecycle/worktree-launch.ts";
import { getSkillVisibilitySpec } from "../../launch/skills/skill-visibility.ts";
import { closeSurfaceAsync } from "../../mux/io.ts";
import { createSurface, sendShellCommand } from "../../mux.ts";
import { clearSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import { getDoneSentinelFile, type StoredSubagentLaunchMetadata } from "../../session/session-files.ts";
import { formatTimeoutWarning } from "../../child/timeout-reminders.ts";
import { SPAWNING_TOOL_NAMES } from "../../tools/tool-names.ts";
import type { RunningSubagent } from "../../types.ts";
import { untilChildSpawns } from "../watch/child-start-wait.ts";
import { completeMessageRules } from "../../messaging/message-rules.ts";
import { openRunUsageGeneration } from "../../observe/child-run-usage.ts";
import { setWorktreeState } from "../../worktree/lifecycle/worktree-record-writes.ts";
import { clearStoppedGeneration } from "../../worktree/lifecycle/worktree-stop-proof.ts";
import { withinWorktreeRun } from "../../worktree/lifecycle/worktree-run-end.ts";

export interface TimeoutWrapUpRuntime {
	getShellReadyDelayMs(): number;
}

function throwIfAborted(signal?: AbortSignal) {
	if (!signal?.aborted) return;
	throw signal.reason instanceof Error ? signal.reason : new Error("Timeout wrap-up restart aborted.");
}

function waitForDelay(ms: number, signal?: AbortSignal) {
	if (ms <= 0) {
		throwIfAborted(signal);

		return Promise.resolve();
	}

	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason instanceof Error ? signal.reason : new Error("Timeout wrap-up restart aborted."));
		};

		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);

		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function rememberTail(current: string | undefined, chunk: Buffer | string) {
	return `${current ?? ""}${chunk.toString()}`.slice(-4000);
}

function getWrapUpPrompt(running: RunningSubagent) {
	const wrapUp = running.timeoutWrapUp;

	if (!wrapUp) throw new Error("Cannot restart timeout wrap-up before a soft deadline is recorded.");
	const baseline = wrapUp.kind === "timeout" ? running.startTime : (running.lastProgressAt ?? running.startTime);
	const spentSeconds = Math.max(0, Math.round((Date.now() - baseline) / 1000));

	return (
		`${formatTimeoutWarning(wrapUp.kind, wrapUp.seconds, spentSeconds)}\n\n` +
		"The parent runtime interrupted your previous active operation at the warning threshold so the remaining time is reserved for this report. " +
		"Do not retry the interrupted tool, call any tool, or begin new work. " +
		"Summarize only the committed work visible in this session and report what remains unfinished."
	);
}

interface WrapUpLaunchParts {
	args: string[];
	env: Record<string, string>;
	cwd: string | undefined;
	prompt: string;
}

function buildWrapUpEnv(metadata: StoredSubagentLaunchMetadata, running: RunningSubagent) {
	return childLaunchEnv(parseEnvString(metadata.env), {
		...launcherFacts(),
		name: running.name,
		agent: running.agent,
		sessionFile: running.sessionFile,
		parentSession: undefined,
		autoExit: true,
		noSession: running.noSession,
		parentInbox: running.parentInbox,
		treeDirectory: running.treeDirectory,
		messageRules: completeMessageRules(metadata),
		replyDeadline: INHERITED,
		timeout: running.timeoutBudget?.timeoutSeconds,
		idleTimeout: running.timeoutBudget?.idleTimeoutSeconds,
		timeoutWarnThreshold: running.timeoutWarnThreshold,
		runStartedAt: running.startTime,
		wrapUp: true,
		contextWarnThreshold: undefined,
		contextWarnStep: undefined,
		spawnGrant: { budget: 0, spawnable: [], width: null },
		deniedTools: new Set([...(metadata.denyTools ?? []), ...SPAWNING_TOOL_NAMES]),
		// WARNING: a wrap-up run calls no tool, so it gets no exec_command.
		execCommand: false,
		extensions: metadata.extensions ?? INHERITED,
		skillVisibility: getSkillVisibilitySpec(metadata.skills),
		appendSystemPrompt: launchedAppendSystemPrompt(metadata),
		// WARNING: a file of its own: the previous process can outlive a failed close and still write its report.
		runUsageFile: openRunUsageGeneration(running),
		agentConfigDir: persistedUserAgentConfigDir(metadata) || INHERITED,
		packageDir: "",
		worktree: metadata.worktree ?? noOwnWorktree(),
		folderWorktree: childFolderWorktree(metadata.worktree, getResumeCwd(metadata) ?? process.cwd()),
	});
}

async function getWrapUpLaunchParts(running: RunningSubagent, signal?: AbortSignal) {
	const metadata = running.launchMetadata;

	if (!metadata) throw new Error("The original launch metadata is unavailable.");
	const subagentDonePath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "child", "subagent-done.ts");

	const invocationMetadata = { ...metadata };

	if (running.modelRef) invocationMetadata.modelRef = running.modelRef;

	const extensionArgs = getExtensionLaunchArgs(invocationMetadata.extensions, subagentDonePath, false);

	const parityArgs = [
		...getPersistedPromptLaunchArgs(invocationMetadata),
		...(await getPersistedSessionParityArgs(invocationMetadata, running.mode, false)),
	].filter((arg) => arg !== "--no-session");

	throwIfAborted(signal);
	const env = buildWrapUpEnv(invocationMetadata, running);

	return {
		args: [...extensionArgs, ...parityArgs],
		env,
		cwd: getResumeCwd(invocationMetadata),
		prompt: getWrapUpPrompt(running),
	} satisfies WrapUpLaunchParts;
}

export async function restartSubagentForTimeoutWrapUp(
	running: RunningSubagent,
	runtime: TimeoutWrapUpRuntime,
	signal?: AbortSignal,
) {
	const { worktree } = running;

	if (!worktree) return startWrapUpGeneration(running, runtime, signal);

	await withinWorktreeRun(running, async () => {
		const proof = await clearStoppedGeneration(running, worktree);

		if (!proof.proven) {
			throw new Error(
				`The wrap-up restart was refused because the previous child is not proven stopped: ${proof.reason}.`,
			);
		}

		await setWorktreeState(worktree, "restarting");
		await startWrapUpGeneration(running, runtime, signal);
		await setWorktreeState(worktree, "running");
	});
}

async function startWrapUpGeneration(running: RunningSubagent, runtime: TimeoutWrapUpRuntime, signal?: AbortSignal) {
	const launch = await getWrapUpLaunchParts(running, signal);
	throwIfAborted(signal);
	clearSubagentExitSidecar(running.sessionFile);
	running.autoExit = true;
	running.surfaceClosePromise = undefined;
	running.timeoutKillFailed = undefined;

	if (running.mode === "background") {
		await restartBackgroundWrapUpProcess(running, launch, signal);

		return;
	}

	await restartInteractiveWrapUpSurface(running, launch, runtime, signal);
}

async function restartBackgroundWrapUpProcess(
	running: RunningSubagent,
	launch: WrapUpLaunchParts,
	signal?: AbortSignal,
) {
	const invocation = getPiInvocation([...buildResumePiArgs(running.sessionFile, "background"), ...launch.args]);

	throwIfAborted(signal);

	const hosted = startHostedBackgroundChild({
		name: running.launchMetadata?.sessionTitle ?? running.title ?? running.name,
		invocation,
		cwd: launch.cwd,
		envOverrides: launch.env,
		denyPatterns: resolveDenyEnvPatterns(running.launchMetadata?.denyEnv),
		parentClosePolicy: running.parentClosePolicy,
		stdinText: launch.prompt,
		onOutput: (tail) => {
			running.stdoutTail = tail;
			running.stderrTail = tail;
		},
	});

	running.hostedTerminal = hosted?.kind === "hosted" ? hosted.terminal : undefined;
	running.backgroundHostFallback = hosted?.kind === "fallback" ? hosted.reason : undefined;

	if (hosted?.kind === "hosted") {
		running.childProcess = hosted.child;
		await untilChildSpawns(hosted.child, signal);

		return;
	}

	const spawnOptions: SpawnOptions = {
		detached: true,
		stdio: running.parentClosePolicy === "continue" ? ["pipe", "ignore", "ignore"] : ["pipe", "pipe", "pipe"],
		env: getSubagentChildProcessEnv(invocation, launch.env, resolveDenyEnvPatterns(running.launchMetadata?.denyEnv)),
	};

	if (launch.cwd) spawnOptions.cwd = launch.cwd;

	const child = spawn(invocation.command, invocation.args, spawnOptions);

	running.childProcess = child;
	endChildInput(child.stdin, launch.prompt);
	child.unref();
	child.stdout?.on("data", (chunk: Buffer) => {
		running.stdoutTail = rememberTail(running.stdoutTail, chunk);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		running.stderrTail = rememberTail(running.stderrTail, chunk);
	});

	// WARNING: await "spawn" before anyone may stop looking at this child; an unobserved spawn error ends the process.
	await once(child, "spawn");
}

async function openWrapUpSurface(running: RunningSubagent, metadata: StoredSubagentLaunchMetadata) {
	const surface = await createSurface(metadata.sessionTitle ?? running.title ?? running.name, {
		policy: running.herdrPlacementPolicy ?? metadata.herdrPlacementPolicy,
		parentClosePolicy: running.parentClosePolicy,
		owner: running.surfaceOwner,
	});

	running.surface = surface;

	return surface;
}

function buildWrapUpShellInput(
	running: RunningSubagent,
	metadata: StoredSubagentLaunchMetadata,
	launch: WrapUpLaunchParts,
	doneSentinelFile: string,
	surface: string,
) {
	const piArgs = buildResumePiArgs(running.sessionFile, "interactive");
	piArgs.push(...launch.args);

	const taskPath = writeResumeTaskArtifact(
		running.name,
		launch.prompt,
		running.sessionFile,
		launch.cwd ?? process.cwd(),
	);

	piArgs.push(`@${taskPath}`);
	placeChildInSurface(launch.env, surface);

	return {
		cwd: launch.cwd ?? undefined,
		piArgs,
		envOverrides: launch.env,
		denyEnv: metadata.denyEnv,
		doneSentinelFile,
	};
}

async function disposeFailedWrapUpLaunch(running: RunningSubagent, surface: string) {
	let closeFailure: string | undefined;

	try {
		await closeSurfaceAsync(surface);
	} catch (error) {
		running.timeoutKillFailed = true;
		closeFailure = error instanceof Error ? error.message : String(error);
	}

	if (running.surface === surface) running.surface = undefined;

	return closeFailure;
}

async function restartInteractiveWrapUpSurface(
	running: RunningSubagent,
	launch: WrapUpLaunchParts,
	runtime: TimeoutWrapUpRuntime,
	signal?: AbortSignal,
) {
	const metadata = running.launchMetadata;

	if (!metadata) throw new Error("The original launch metadata is unavailable.");
	throwIfAborted(signal);

	const surface = await openWrapUpSurface(running, metadata);
	let disposeCapsule: (() => void) | undefined;

	try {
		const doneSentinelFile = getDoneSentinelFile(running.sessionFile, `${running.id}-wrap-up`);
		const shellInput = buildWrapUpShellInput(running, metadata, launch, doneSentinelFile, surface);
		const { command, dispose } = buildInteractiveShellCommand(shellInput);

		disposeCapsule = dispose;

		await waitForDelay(runtime.getShellReadyDelayMs(), signal);
		throwIfAborted(signal);
		sendShellCommand(surface, command);

		running.doneSentinelFile = doneSentinelFile;
	} catch (error) {
		disposeCapsule?.();
		const closeFailure = await disposeFailedWrapUpLaunch(running, surface);

		running.doneSentinelFile = undefined;

		if (closeFailure !== undefined) {
			const failure = error instanceof Error ? error.message : String(error);

			throw new Error(`${failure}; closing the wrap-up surface ${surface} also failed: ${closeFailure}`, {
				cause: error,
			});
		}

		throw error;
	}
}
