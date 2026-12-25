import { placeChildInSurface } from "../launch-contract/child-launch-env.ts";
import { startBackgroundChild } from "../launch/process/background-child.ts";
import { getPiInvocation } from "../launch/process/child-command.ts";
import { resolveDenyEnvPatterns } from "../launch/process/child-env.ts";
import { writeResumeTaskArtifact } from "../launch/prompt-artifacts.ts";
import { buildResumePiArgs } from "../session/session-resume.ts";
import { confirmPaneStartedChild } from "../launch/process/spawn-acknowledgement.ts";
import { buildInteractiveShellCommand, type InteractiveShellCommandInput } from "../launch/process/shell-command.ts";
import { closeSurface, createSurface, herdrPlacementSetting, sendShellCommand } from "../mux.ts";
import { getShellReadyDelayMs } from "../launch/process/shell-ready-delay.ts";
import { untilChildSpawns } from "../launch/process/child-start-wait.ts";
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
	displayName: string;
}

export async function deliverResumedBackground(input: ResumeDeliveryInput) {
	let child: BackgroundChildProcess;

	try {
		child = startBackgroundChild(input.running, {
			name: input.name,
			invocation: getPiInvocation([
				...buildResumePiArgs(input.sessionFile, "background"),
				...input.extensionArgs,
				...input.parityArgs,
			]),
			cwd: input.resumeCwd,
			envOverrides: input.resumeEnvVars,
			denyPatterns: resolveDenyEnvPatterns(input.invocationMetadata?.denyEnv),
			parentClosePolicy: input.running.parentClosePolicy,
			stdinText: input.expandedTask,
		});
	} catch (error) {
		throw notStarted(error);
	}

	if (!mustConfirmStart(input)) return;

	try {
		await untilChildSpawns(child);
	} catch (error) {
		throw notStarted(error);
	}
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
		await confirmPaneStartedChild({
			doneSentinelFile: shell.doneSentinelFile,
			child: "resumed child",
			owner: `session ${input.sessionFile}`,
			ifUnconfirmed: "it may run",
		});
	} catch (error) {
		throw notStarted(error);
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

	await new Promise<void>((settle) => setTimeout(settle, getShellReadyDelayMs()));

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
