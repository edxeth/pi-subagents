import { placeChildInSurface } from "../launch-contract/child-launch-env.ts";
import { spawn, type SpawnOptions } from "node:child_process";
import { startHostedBackgroundChild } from "../launch/process/background-host.ts";
import { endChildInput } from "../launch/process/child-input.ts";
import { getPiInvocation, getSubagentChildProcessEnv, type PiInvocation } from "../launch/process/child-command.ts";
import { resolveDenyEnvPatterns } from "../launch/process/child-env.ts";
import { writeResumeTaskArtifact } from "../launch/prompt-artifacts.ts";
import { buildResumePiArgs } from "../session/session-resume.ts";
import {
	awaitSpawnAcknowledgement,
	SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS,
} from "../launch/process/spawn-acknowledgement.ts";
import { forgetLauncherLink } from "../launch/process/launcher-link.ts";
import { buildInteractiveShellCommand, type InteractiveShellCommandInput } from "../launch/process/shell-command.ts";
import { closeSurface, createSurface, herdrPlacementSetting, sendShellCommand } from "../mux.ts";
import { untilChildSpawns } from "../child-run/watch/child-start-wait.ts";
import { resolveResumeHerdrPlacementPolicy } from "./resume-invocation.ts";
import { ChildNotStartedError } from "../worktree/lifecycle/worktree-resume.ts";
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
}

function notStarted(cause: unknown) {
	return new ChildNotStartedError(cause instanceof Error ? cause.message : String(cause), { cause });
}

// WARNING: a child worktree may be given back only when its child provably never started, so that start is awaited.
function mustConfirmStart(input: ResumeDeliveryInput) {
	return input.running.worktree !== undefined;
}

export interface ResumeInteractiveDeliveryInput extends ResumeDeliveryInput {
	runtime: { getShellReadyDelayMs(): number };
	displayName: string;
}

export async function deliverResumedBackground(input: ResumeDeliveryInput) {
	let child: BackgroundChildProcess;

	try {
		const invocation = resumedBackgroundInvocation(input);
		child = hostResumedBackground(input, invocation) ?? spawnResumedBackground(input, invocation);
	} catch (error) {
		throw notStarted(error);
	}

	endChildInput(child.stdin, input.expandedTask);

	child.unref();
	input.running.childProcess = child;
	child.stdout?.on("data", (chunk: Buffer) => {
		input.running.stdoutTail = rememberTail(input.running.stdoutTail, chunk);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		input.running.stderrTail = rememberTail(input.running.stderrTail, chunk);
	});

	if (!mustConfirmStart(input)) return;

	try {
		await untilChildSpawns(child);
	} catch (error) {
		throw notStarted(error);
	}
}

function resumedBackgroundInvocation(input: ResumeDeliveryInput) {
	return getPiInvocation([
		...buildResumePiArgs(input.sessionFile, "background"),
		...input.extensionArgs,
		...input.parityArgs,
	]);
}

function hostResumedBackground(input: ResumeDeliveryInput, invocation: PiInvocation) {
	const outcome = startHostedBackgroundChild({
		name: input.name,
		invocation,
		cwd: input.resumeCwd,
		envOverrides: input.resumeEnvVars,
		denyPatterns: resolveDenyEnvPatterns(input.invocationMetadata?.denyEnv),
		parentClosePolicy: input.running.parentClosePolicy,
		stdinText: input.expandedTask,
		onOutput: (tail) => {
			input.running.stdoutTail = tail;
			input.running.stderrTail = tail;
		},
	});

	input.running.hostedTerminal = outcome?.kind === "hosted" ? outcome.terminal : undefined;
	input.running.backgroundHostFallback = outcome?.kind === "fallback" ? outcome.reason : undefined;

	return outcome?.kind === "hosted" ? outcome.child : undefined;
}

function spawnResumedBackground(input: ResumeDeliveryInput, invocation: PiInvocation) {
	const spawnOptions: SpawnOptions = {
		detached: true,
		stdio: input.running.parentClosePolicy === "continue" ? ["pipe", "ignore", "ignore"] : ["pipe", "pipe", "pipe"],
		env: getSubagentChildProcessEnv(input.resumeEnvVars, resolveDenyEnvPatterns(input.invocationMetadata?.denyEnv)),
	};

	if (input.resumeCwd) spawnOptions.cwd = input.resumeCwd;

	return spawn(invocation.command, invocation.args, spawnOptions);
}

export async function deliverResumedInteractive(input: ResumeInteractiveDeliveryInput) {
	let shell: ResumeShellDelivery;

	try {
		shell = await prepareResumeShell(input);
	} catch (error) {
		throw notStarted(error);
	}

	await deliverResumeShellCommand(input, shell);

	if (!mustConfirmStart(input)) return;

	try {
		await confirmResumedChildStarted(input, shell.doneSentinelFile);
	} catch (error) {
		forgetLauncherLink(shell.doneSentinelFile);
		throw error;
	}
}

async function prepareResumeShell(input: ResumeInteractiveDeliveryInput) {
	const surfaceName = input.invocationMetadata?.sessionTitle ?? input.displayName;

	const policy = resolveResumeHerdrPlacementPolicy(input.invocationMetadata, herdrPlacementSetting());

	input.running.herdrPlacementPolicy = policy;

	const surface = await createSurface(surfaceName, {
		policy,
		parentClosePolicy: input.running.parentClosePolicy,
		owner: input.running.surfaceOwner,
	});

	try {
		return resumeShellCommand(input, surface);
	} catch (error) {
		try {
			closeSurface(surface);
		} catch (closeError) {
			throw new Error(
				`${error instanceof Error ? error.message : String(error)}; closing the terminal ${surface} also failed: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
				{ cause: closeError },
			);
		}

		throw error;
	}
}

function resumeShellCommand(input: ResumeInteractiveDeliveryInput, surface: string) {
	const doneSentinelFile = getDoneSentinelFile(input.sessionFile, input.running.id);
	const piArgs = buildResumeInteractivePiArgs(input);
	placeChildInSurface(input.resumeEnvVars, surface);

	const shellCommandInput: InteractiveShellCommandInput = {
		cwd: input.resumeCwd ?? undefined,
		piArgs,
		envOverrides: input.resumeEnvVars,
		denyEnv: input.invocationMetadata?.denyEnv,
		doneSentinelFile,
	};

	if (mustConfirmStart(input)) shellCommandInput.acknowledgeSpawn = true;

	const { command, dispose } = buildInteractiveShellCommand(shellCommandInput);

	return { surface, command, dispose, doneSentinelFile } satisfies ResumeShellDelivery;
}

async function confirmResumedChildStarted(input: ResumeInteractiveDeliveryInput, doneSentinelFile: string) {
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

function buildResumeInteractivePiArgs(input: ResumeInteractiveDeliveryInput) {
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

async function deliverResumeShellCommand(input: ResumeInteractiveDeliveryInput, shell: ResumeShellDelivery) {
	const { surface, command, dispose } = shell;

	await new Promise<void>((settle) => setTimeout(settle, input.runtime.getShellReadyDelayMs()));

	try {
		sendShellCommand(surface, command);
	} catch (sendError) {
		dispose();
		trackUnclosedSurface(input, shell, sendError instanceof Error ? sendError : new Error(String(sendError)));

		return;
	}

	input.running.surface = surface;
	input.running.doneSentinelFile = shell.doneSentinelFile;
}

function trackUnclosedSurface(input: ResumeInteractiveDeliveryInput, shell: ResumeShellDelivery, sendError: Error) {
	try {
		closeSurface(shell.surface);
	} catch (closeError) {
		input.running.surface = shell.surface;
		input.running.doneSentinelFile = shell.doneSentinelFile;
		input.running.startWarning = `Sending the launch command to terminal ${shell.surface} failed (${sendError.message}), and closing that terminal failed too (${closeError instanceof Error ? closeError.message : String(closeError)}), so the child may run there or may never have started. It is tracked as running until its terminal ends; stop it with subagent_kill if it did not start.`;

		return;
	}

	throw sendError;
}

function rememberTail(current: string | undefined, chunk: Buffer | string) {
	return `${current ?? ""}${chunk.toString()}`.slice(-4000);
}
