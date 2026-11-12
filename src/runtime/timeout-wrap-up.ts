import { spawn, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getArtifactStorageRoot } from "../artifact-storage.ts";
import { buildAppendSystemInheritancePlan } from "../launch/append-system.ts";
import { startHostedBackgroundChild } from "../launch/background-host.ts";
import { getPiInvocation, getSubagentChildProcessEnv } from "../launch/child-command.ts";
import { resolveDenyEnvPatterns } from "../launch/child-env.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "../launch/context-boundary.ts";
import { parseEnvString } from "../launch/env.ts";
import { getExtensionLaunchArgs, getPersistedPromptLaunchArgs, getPersistedSessionParityArgs } from "../launch/prep.ts";
import { writeResumeTaskArtifact } from "../launch/prompt-artifacts.ts";
import { buildResumePiArgs, getResumeCwd } from "../launch/resume.ts";
import { buildInteractiveShellCommand, type InteractiveShellCommandInput } from "../launch/shell-command.ts";
import { persistedChildWorktreeEnv } from "../launch/worktree-launch.ts";
import { getSkillVisibilitySpec, PI_SUBAGENT_SKILL_VISIBILITY } from "../launch/skill-visibility.ts";
import { createZellijCommandSurface } from "../mux/zellij-placement.ts";
import { getZellijShellCommand, resolveZellijTarget, type ZellijTarget } from "../mux/zellij-runtime.ts";
import { closeSurfaceAsync } from "../mux/io.ts";
import { createSurface, getMuxBackend, sendShellCommand } from "../mux.ts";
import { clearSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { getDoneSentinelFile, type StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { PI_SUBAGENT_CONTEXT_WARN_STEP, PI_SUBAGENT_CONTEXT_WARN_THRESHOLD } from "../tools/context-reminders.ts";
import {
	formatTimeoutWarning,
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
	PI_SUBAGENT_TIMEOUT_WRAP_UP,
} from "../tools/timeout-reminders.ts";
import { SPAWNING_TOOL_NAMES } from "../tools/tool-names.ts";
import type { RunningSubagent } from "../types.ts";
import { messageRuleEnv, parentIdentityEnv } from "./message-rules.ts";
import { PI_SUBAGENT_TREE_DIR } from "./tree-membership.ts";
import { setWorktreeState } from "./worktree-record-writes.ts";
import { clearStoppedGeneration } from "./worktree-stop-proof.ts";
import { withinWorktreeRun } from "./worktree-run-end.ts";

export interface TimeoutWrapUpRuntime {
	getShellReadyDelayMs(): number;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	throw signal.reason instanceof Error ? signal.reason : new Error("Timeout wrap-up restart aborted.");
}

function waitForDelay(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) {
		throwIfAborted(signal);

		return Promise.resolve();
	}

	return new Promise((resolve, reject) => {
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

function rememberTail(current: string | undefined, chunk: Buffer | string): string {
	return `${current ?? ""}${chunk.toString()}`.slice(-4000);
}

function getWrapUpPrompt(running: RunningSubagent): string {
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

/** Wrap-up restarts delegate nothing: the persisted deny list plus every
 * spawning-capable tool is denied outright. */
function collectWrapUpDeniedTools(invocationMetadata: StoredSubagentLaunchMetadata): Set<string> {
	const deniedTools = new Set(invocationMetadata.denyTools);

	for (const toolName of SPAWNING_TOOL_NAMES) deniedTools.add(toolName);

	return deniedTools;
}

/** A wrap-up restart runs with the persisted env plus inherited system config,
 * then hard-coded report-only limits: no spawn budget, no tools, auto-exit on. */
interface WrapUpLaunchParts {
	args: string[];
	env: Record<string, string>;
	cwd: string | undefined;
	prompt: string;
}

/** Persisted env, inherited system config, and the wrap-up deny set. Order
 * matters only within each group: later writes override earlier ones. */
function applyWrapUpInheritedEnv(env: Record<string, string>, invocationMetadata: StoredSubagentLaunchMetadata): void {
	if (invocationMetadata.env) Object.assign(env, parseEnvString(invocationMetadata.env));
	Object.assign(
		env,
		buildAppendSystemInheritancePlan({
			inheritAppendSystem: invocationMetadata.inheritAppendSystem === true,
			systemPromptMode: invocationMetadata.systemPromptMode,
			systemPrompt: invocationMetadata.systemPrompt,
			boundarySystemPrompt: invocationMetadata.boundarySystemPrompt ? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT : undefined,
		}).env,
	);

	if (invocationMetadata.agentConfigDir) env.PI_CODING_AGENT_DIR = invocationMetadata.agentConfigDir;

	if (invocationMetadata.extensions !== undefined) {
		env.PI_SUBAGENT_EXTENSIONS = invocationMetadata.extensions.join(",");
	}
}

/** Wrap-up restarts delegate nothing: the persisted deny list plus every
 * spawning-capable tool is denied outright. */
function applyWrapUpDenyEnv(env: Record<string, string>, invocationMetadata: StoredSubagentLaunchMetadata): void {
	env[PI_SUBAGENT_SKILL_VISIBILITY] = getSkillVisibilitySpec(invocationMetadata.skills);
	const deniedTools = collectWrapUpDeniedTools(invocationMetadata);

	if (deniedTools.size > 0) env.PI_DENY_TOOLS = [...deniedTools].join(",");
}

/** Re-publish the original budget clocks so the report-only child inherits
 * what is left of the run's hard limits. */
function applyWrapUpBudgetEnv(env: Record<string, string>, running: RunningSubagent): void {
	env[PI_SUBAGENT_CONTEXT_WARN_THRESHOLD] = "";
	env[PI_SUBAGENT_CONTEXT_WARN_STEP] = "";
	env[PI_SUBAGENT_TIMEOUT] = running.timeoutBudget?.timeoutSeconds ? String(running.timeoutBudget.timeoutSeconds) : "";
	env[PI_SUBAGENT_IDLE_TIMEOUT] = running.timeoutBudget?.idleTimeoutSeconds
		? String(running.timeoutBudget.idleTimeoutSeconds)
		: "";
	env[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD] = running.timeoutWarnThreshold ? String(running.timeoutWarnThreshold) : "";
	env[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(running.startTime);
	env[PI_SUBAGENT_TIMEOUT_WRAP_UP] = "1";
}

/** Identity and report-only limits that every wrap-up child carries. */
function applyWrapUpIdentityEnv(env: Record<string, string>, running: RunningSubagent): void {
	env.PI_SUBAGENT_NAME = running.name;
	env.PI_SUBAGENT_AGENT = running.agent ?? "";
	env.PI_SUBAGENT_SESSION = running.sessionFile;
	env.PI_SUBAGENT_AUTO_EXIT = "1";
	env.PI_SUBAGENT_SPAWN_BUDGET = "0";
	env.PI_SUBAGENT_SPAWNABLE = "";
	env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE = "";
	env.PI_PACKAGE_DIR = "";
	env.PI_ARTIFACT_PROJECT_ROOT = getArtifactStorageRoot();
	// The inbox the run was launched or resumed with, never an inherited grandparent's.
	// Only a verifier attempt or an adopted verified run has none; neither takes messages.
	env.PI_SUBAGENT_PARENT_INBOX = running.parentInbox ?? "";
	env[PI_SUBAGENT_TREE_DIR] = running.treeDirectory ?? "";
	// The wrap-up restart is launched by the same parent process as the run it ends.
	Object.assign(env, parentIdentityEnv());
}

function buildWrapUpEnv(invocationMetadata: StoredSubagentLaunchMetadata, running: RunningSubagent) {
	const env: Record<string, string> = {};

	applyWrapUpInheritedEnv(env, invocationMetadata);
	applyWrapUpDenyEnv(env, invocationMetadata);
	applyWrapUpBudgetEnv(env, running);
	applyWrapUpIdentityEnv(env, running);
	Object.assign(env, messageRuleEnv(invocationMetadata));

	// Last, as at launch: the report-only child runs in the same worktree under the same guard.
	if (invocationMetadata.worktree) Object.assign(env, persistedChildWorktreeEnv(invocationMetadata.worktree));

	return env;
}

/**
 * Migration-added guard: the plain wrap-up surface must exist before the
 * shell command is delivered; there is nothing to send it to otherwise.
 */
function requireCreatedWrapUpSurface(surface: string | undefined): string {
	if (!surface) throw new Error("The wrap-up surface was not created.");

	return surface;
}

async function getWrapUpLaunchParts(running: RunningSubagent, signal?: AbortSignal): Promise<WrapUpLaunchParts> {
	const metadata = running.launchMetadata;

	if (!metadata) throw new Error("The original launch metadata is unavailable.");
	const subagentDonePath = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "subagent-done.ts");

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
	};
}

/**
 * Replace the killed generation with a report-only continuation of the same
 * session. A worktree child keeps its claim through the gap, its record says
 * `restarting` until the continuation started, and nothing is captured: the
 * run has not ended. A run the parent gave up (handed over or abandoned) gets
 * no continuation.
 */
export async function restartSubagentForTimeoutWrapUp(
	running: RunningSubagent,
	runtime: TimeoutWrapUpRuntime,
	signal?: AbortSignal,
): Promise<void> {
	const { worktree } = running;

	if (!worktree) return startWrapUpGeneration(running, runtime, signal);

	// Under the parent's ownership of the run: a run it gave up starts no replacement, and giving up waits for this.
	await withinWorktreeRun(running, async () => {
		// Proof of stop: no replacement while the previous generation may still run in the folder; the run end then keeps it.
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

async function startWrapUpGeneration(
	running: RunningSubagent,
	runtime: TimeoutWrapUpRuntime,
	signal?: AbortSignal,
): Promise<void> {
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
): Promise<void> {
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
		// A terminal merges stdout and stderr, so its output stands for both tails.
		onOutput: (tail) => {
			running.stdoutTail = tail;
			running.stderrTail = tail;
		},
	});

	running.hostedTerminal = hosted?.kind === "hosted" ? hosted.terminal : undefined;
	running.backgroundHostFallback = hosted?.kind === "fallback" ? hosted.reason : undefined;

	if (hosted?.kind === "hosted") {
		running.childProcess = hosted.child;
		await once(hosted.child, "spawn");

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
	child.stdin?.end(launch.prompt);
	child.unref();
	child.stdout?.on("data", (chunk: Buffer) => {
		running.stdoutTail = rememberTail(running.stdoutTail, chunk);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		running.stderrTail = rememberTail(running.stderrTail, chunk);
	});

	// A failed spawn returns a child with no pid and reports its error on the next
	// tick. The caller may stop looking at this child before then (a deadline or an
	// abort that lands during startup), and an error nobody observes ends the
	// process. Wait for Node's own readiness event: `spawn` when the child started,
	// otherwise the spawn error, which rejects here into the caller's failed-start
	// handling. `once` removes its own listeners and leaves the caller's alone.
	await once(child, "spawn");
}

async function resolveWrapUpZellijTarget(): Promise<ZellijTarget | undefined> {
	return getMuxBackend() === "zellij" ? await resolveZellijTarget() : undefined;
}

interface WrapUpZellijContext {
	groupKey: string;
	parentPaneId: number;
	policy: StoredSubagentLaunchMetadata["zellijPlacementPolicy"];
}

/** Placement inside the parent's zellij group, only when the parent itself
 * runs in zellij and records a placement group. */
function buildWrapUpZellijContext(metadata: StoredSubagentLaunchMetadata): WrapUpZellijContext | undefined {
	const parentPaneId = Number(process.env.ZELLIJ_PANE_ID);

	return metadata.zellijPlacementGroupKey && Number.isInteger(parentPaneId)
		? {
				groupKey: metadata.zellijPlacementGroupKey,
				parentPaneId,
				policy: metadata.zellijPlacementPolicy,
			}
		: undefined;
}

async function openPlainWrapUpSurface(
	running: RunningSubagent,
	metadata: StoredSubagentLaunchMetadata,
	zellijContext: WrapUpZellijContext | undefined,
): Promise<string> {
	const surface = await createSurface(metadata.sessionTitle ?? running.title ?? running.name, {
		herdr: { policy: metadata.herdrPlacementPolicy },
		herdrCore: { parentClosePolicy: running.parentClosePolicy },
		zellij: zellijContext,
	});

	running.surface = surface;

	return surface;
}

function buildWrapUpShellInput(
	running: RunningSubagent,
	metadata: StoredSubagentLaunchMetadata,
	launch: WrapUpLaunchParts,
	doneSentinelFile: string,
	zellijTarget: ZellijTarget | undefined,
	surface: string | undefined,
): InteractiveShellCommandInput {
	const piArgs = buildResumePiArgs(running.sessionFile, "interactive");
	piArgs.push(...launch.args);

	const taskPath = writeResumeTaskArtifact(
		running.name,
		launch.prompt,
		running.sessionFile,
		launch.cwd ?? process.cwd(),
	);

	piArgs.push(`@${taskPath}`);

	if (zellijTarget) launch.env.ZELLIJ_SESSION_NAME = zellijTarget.sessionName;

	if (surface) launch.env.PI_SUBAGENT_SURFACE = surface;

	const shellInput: InteractiveShellCommandInput = {
		cwd: launch.cwd ?? undefined,
		piArgs,
		envOverrides: launch.env,
		denyEnv: metadata.denyEnv,
		doneSentinelFile,
	};

	if (zellijTarget) shellInput.deriveZellijPaneSurface = true;

	return shellInput;
}

/** Deliver the wrap-up command: zellij creates its own command surface; a
 * plain backend waits for shell readiness, then sends into the created pane. */
async function dispatchWrapUpShell(
	running: RunningSubagent,
	metadata: StoredSubagentLaunchMetadata,
	command: string,
	zellijTarget: ZellijTarget | undefined,
	zellijContext: WrapUpZellijContext | undefined,
	surface: string | undefined,
	runtime: TimeoutWrapUpRuntime,
	signal?: AbortSignal,
): Promise<string> {
	if (zellijTarget) {
		const zellijSurface = await createZellijCommandSurface(
			metadata.sessionTitle ?? running.title ?? running.name,
			zellijTarget,
			getZellijShellCommand(command),
			zellijContext,
		);

		running.surface = zellijSurface;
		running.zellijTarget = zellijTarget;

		return zellijSurface;
	}

	await waitForDelay(runtime.getShellReadyDelayMs(), signal);
	throwIfAborted(signal);
	const plainSurface = requireCreatedWrapUpSurface(surface);
	sendShellCommand(plainSurface, command);

	return plainSurface;
}

/** Close a half-started wrap-up launch so no pane or credential capsule
 * outlives the failure. Returns why the close failed, when it did. */
async function disposeFailedWrapUpLaunch(
	running: RunningSubagent,
	surface: string | undefined,
	zellijTarget: ZellijTarget | undefined,
): Promise<string | undefined> {
	if (!surface) return undefined;
	let closeFailure: string | undefined;

	try {
		await closeSurfaceAsync(surface, zellijTarget);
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
): Promise<void> {
	const metadata = running.launchMetadata;

	if (!metadata) throw new Error("The original launch metadata is unavailable.");
	const zellijTarget = await resolveWrapUpZellijTarget();
	throwIfAborted(signal);
	const zellijContext = buildWrapUpZellijContext(metadata);

	let surface: string | undefined;
	let disposeCapsule: (() => void) | undefined;

	try {
		if (!zellijTarget) {
			surface = await openPlainWrapUpSurface(running, metadata, zellijContext);
		}

		const doneSentinelFile = getDoneSentinelFile(running.sessionFile, `${running.id}-wrap-up`);
		const shellInput = buildWrapUpShellInput(running, metadata, launch, doneSentinelFile, zellijTarget, surface);
		const { command, dispose } = buildInteractiveShellCommand(shellInput);

		disposeCapsule = dispose;

		surface = await dispatchWrapUpShell(
			running,
			metadata,
			command,
			zellijTarget,
			zellijContext,
			surface,
			runtime,
			signal,
		);

		// The created pane is owned here from now on, so an abort that lands
		// after creation must throw into the catch that closes it. The plain
		// path has no check after its send; HEAD did not either.
		if (zellijTarget) throwIfAborted(signal);

		running.doneSentinelFile = doneSentinelFile;
		running.zellijTarget = zellijTarget;
	} catch (error) {
		// Nothing consumed the capsule; do not leave credentials behind.
		disposeCapsule?.();
		const closeFailure = await disposeFailedWrapUpLaunch(running, surface, zellijTarget);

		running.doneSentinelFile = undefined;
		running.zellijTarget = undefined;

		// A surface that stays open may still run the report-only child, so the parent must hear of it.
		if (closeFailure !== undefined) {
			const failure = error instanceof Error ? error.message : String(error);

			throw new Error(`${failure}; closing the wrap-up surface ${surface} also failed: ${closeFailure}`, {
				cause: error,
			});
		}

		throw error;
	}
}
