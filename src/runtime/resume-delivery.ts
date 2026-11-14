import { spawn, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { startHostedBackgroundChild } from "../launch/background-host.ts";
import { getPiInvocation, getSubagentChildProcessEnv, type PiInvocation } from "../launch/child-command.ts";
import { resolveDenyEnvPatterns } from "../launch/child-env.ts";
import { writeResumeTaskArtifact } from "../launch/prompt-artifacts.ts";
import { buildResumePiArgs } from "../launch/resume.ts";
import { awaitSpawnAcknowledgement, SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS } from "../launch/spawn-acknowledgement.ts";
import { buildInteractiveShellCommand, type InteractiveShellCommandInput } from "../launch/shell-command.ts";
import { createSurface, sendShellCommandToNewSurface } from "../mux.ts";
import { resolveResumeHerdrPlacementPolicy } from "./resume-invocation.ts";
import { getDoneSentinelFile } from "../session/session-files.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import type { BackgroundChildProcess, RunningSubagent } from "../types.ts";

export interface ResumeDeliveryInput {
	running: RunningSubagent;
	sessionFile: string;
	name: string;
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	resumeEnvVars: Record<string, string>;
	resumeCwd: string | undefined;
	expandedTask: string | undefined;
	extensionArgs: string[];
	parityArgs: string[];
	/**
	 * Wait until the child is known to have started (a worktree resume): a
	 * failure that proves it never ran then rejects with `ChildNotStartedError`.
	 */
	confirmStart?: boolean;
}

/**
 * A delivery failure that proves the resumed child never started: no process
 * was spawned, no command reached a pane, or the pane launcher reported that
 * it could not start the child. Every other delivery failure may have started
 * one.
 */
export class ChildNotStartedError extends Error {}

function notStarted(error: Error): ChildNotStartedError {
	return new ChildNotStartedError(error.message, { cause: error });
}

export interface ResumeInteractiveDeliveryInput extends ResumeDeliveryInput {
	runtime: { getShellReadyDelayMs(): number };
	displayName: string;
}

/**
 * Background delivery: a detached child with policy-specific stdio, the task
 * (if any) written to stdin, and bounded stdout/stderr tails kept on the
 * running record.
 */
export async function deliverResumedBackground(input: ResumeDeliveryInput): Promise<void> {
	let child: BackgroundChildProcess;

	try {
		// Building the invocation (a malformed PI_SUBAGENT_PI_COMMAND) and a spawn that Node refuses at once both fail before any
		// process exists. A hosted start fails only before its launcher may start the child (src/launch/background-host.ts).
		const invocation = resumedBackgroundInvocation(input);
		child = hostResumedBackground(input, invocation) ?? spawnResumedBackground(input, invocation);
	} catch (error) {
		throw notStarted(error instanceof Error ? error : new Error(String(error)));
	}

	if (input.expandedTask !== undefined) {
		child.stdin?.end(input.expandedTask);
	} else {
		child.stdin?.end();
	}

	child.unref();
	input.running.childProcess = child;
	child.stdout?.on("data", (chunk: Buffer) => {
		input.running.stdoutTail = rememberTail(input.running.stdoutTail, chunk);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		input.running.stderrTail = rememberTail(input.running.stderrTail, chunk);
	});

	if (!input.confirmStart) return;

	try {
		// A failed spawn reports its error before `spawn`; Node emits `spawn` only once the process runs.
		await once(child, "spawn");
	} catch (error) {
		throw notStarted(error instanceof Error ? error : new Error(String(error)));
	}
}

function resumedBackgroundInvocation(input: ResumeDeliveryInput) {
	return getPiInvocation([
		...buildResumePiArgs(input.sessionFile, "background"),
		...input.extensionArgs,
		...input.parityArgs,
	]);
}

/** The resumed run in a herdr-core terminal of its own, when the parent runs in a herdr-core terminal (src/launch/background-host.ts). */
function hostResumedBackground(
	input: ResumeDeliveryInput,
	invocation: PiInvocation,
): BackgroundChildProcess | undefined {
	const outcome = startHostedBackgroundChild({
		name: input.name,
		invocation,
		cwd: input.resumeCwd,
		envOverrides: input.resumeEnvVars,
		denyPatterns: resolveDenyEnvPatterns(input.invocationMetadata?.denyEnv),
		parentClosePolicy: input.running.parentClosePolicy,
		stdinText: input.expandedTask,
		// A terminal merges stdout and stderr, so its output stands for both tails.
		onOutput: (tail) => {
			input.running.stdoutTail = tail;
			input.running.stderrTail = tail;
		},
	});

	input.running.hostedTerminal = outcome?.kind === "hosted" ? outcome.terminal : undefined;
	input.running.backgroundHostFallback = outcome?.kind === "fallback" ? outcome.reason : undefined;

	return outcome?.kind === "hosted" ? outcome.child : undefined;
}

function spawnResumedBackground(input: ResumeDeliveryInput, invocation: PiInvocation): ReturnType<typeof spawn> {
	const spawnOptions: SpawnOptions = {
		detached: true,
		stdio: input.running.parentClosePolicy === "continue" ? ["pipe", "ignore", "ignore"] : ["pipe", "pipe", "pipe"],
		env: getSubagentChildProcessEnv(
			invocation,
			input.resumeEnvVars,
			resolveDenyEnvPatterns(input.invocationMetadata?.denyEnv),
		),
	};

	if (input.resumeCwd) spawnOptions.cwd = input.resumeCwd;

	return spawn(invocation.command, invocation.args, spawnOptions);
}

/**
 * Interactive delivery: place the resumed run in a new herdr-core terminal, hand it the shell command, and dispose of
 * the command capsule when delivery fails.
 */
export async function deliverResumedInteractive(input: ResumeInteractiveDeliveryInput): Promise<void> {
	let shell: ResumeShellDelivery;

	try {
		shell = await prepareResumeShell(input);
	} catch (error) {
		// No command exists yet, so no pane can have started the child.
		throw notStarted(error instanceof Error ? error : new Error(String(error)));
	}

	await deliverResumeShellCommand(input, shell);

	if (input.confirmStart) await confirmResumedChildStarted(input, shell.doneSentinelFile);
}

/** The surface and the shell command for it; nothing reaches a pane here. */
async function prepareResumeShell(input: ResumeInteractiveDeliveryInput): Promise<ResumeShellDelivery> {
	const surfaceName = input.invocationMetadata?.sessionTitle ?? input.displayName;

	const surface = await createSurface(surfaceName, {
		policy: resolveResumeHerdrPlacementPolicy(input.invocationMetadata, process.env.PI_SUBAGENT_HERDR_PLACEMENT),
		parentClosePolicy: input.running.parentClosePolicy,
	});

	const doneSentinelFile = getDoneSentinelFile(input.sessionFile, input.running.id);
	const piArgs = buildResumeInteractivePiArgs(input);
	input.resumeEnvVars.PI_SUBAGENT_SURFACE = surface;

	const shellCommandInput: InteractiveShellCommandInput = {
		cwd: input.resumeCwd ?? undefined,
		piArgs,
		envOverrides: input.resumeEnvVars,
		denyEnv: input.invocationMetadata?.denyEnv,
		doneSentinelFile,
	};

	if (input.confirmStart) shellCommandInput.acknowledgeSpawn = true;

	const { command, dispose } = buildInteractiveShellCommand(shellCommandInput);

	return { surface, command, dispose, doneSentinelFile };
}

/**
 * Hold the resume until the pane launcher reports the child's start, as a
 * worktree launch does. Only a report that the child never started fails the
 * resume as not started. Without a readable report in time the child may run:
 * the resume stands and the uncertainty is reported.
 */
async function confirmResumedChildStarted(
	input: ResumeInteractiveDeliveryInput,
	doneSentinelFile: string,
): Promise<void> {
	const acknowledgement = await awaitSpawnAcknowledgement(doneSentinelFile, SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS);

	if (acknowledgement.outcome === "unconfirmed") {
		console.warn(
			`[pi-subagents] could not confirm that the pane started the resumed child of session ${input.sessionFile} (${acknowledgement.reason}); it may run`,
		);

		return;
	}

	if (acknowledgement.cleanupWarning) {
		console.warn(
			`[pi-subagents] spawn acknowledgement of session ${input.sessionFile}: ${acknowledgement.cleanupWarning}`,
		);
	}

	if (acknowledgement.outcome === "failed") {
		throw new ChildNotStartedError(
			`The pane could not start the resumed child of session ${input.sessionFile}: ${acknowledgement.error}`,
		);
	}
}

// A follow-up task is delivered as a written artifact reference, not inline argv.
function buildResumeInteractivePiArgs(input: ResumeInteractiveDeliveryInput): string[] {
	const piArgs = buildResumePiArgs(input.sessionFile, "interactive");
	piArgs.push(...input.extensionArgs, ...input.parityArgs);

	if (input.expandedTask !== undefined) {
		const taskPath = writeResumeTaskArtifact(
			input.name,
			input.expandedTask,
			input.sessionFile,
			input.resumeCwd ?? process.cwd(),
		);

		piArgs.push(`@${taskPath}`);
	}

	return piArgs;
}

interface ResumeShellDelivery {
	surface: string;
	command: string;
	dispose: () => void;
	doneSentinelFile: string;
}

async function deliverResumeShellCommand(
	input: ResumeInteractiveDeliveryInput,
	shell: ResumeShellDelivery,
): Promise<void> {
	const { surface, command, dispose } = shell;

	try {
		await new Promise<void>((settle) => setTimeout(settle, input.runtime.getShellReadyDelayMs()));
		sendShellCommandToNewSurface(surface, command);

		input.running.surface = surface;
		input.running.doneSentinelFile = shell.doneSentinelFile;
	} catch (error) {
		// Nothing consumed the capsule; do not leave credentials behind.
		dispose();
		throw error;
	}
}

function rememberTail(current: string | undefined, chunk: Buffer | string): string {
	return `${current ?? ""}${chunk.toString()}`.slice(-4000);
}
