import { spawn, type SpawnOptions } from "node:child_process";
import { getPiInvocation, getSubagentChildProcessEnv } from "../launch/child-command.ts";
import { resolveDenyEnvPatterns } from "../launch/child-env.ts";
import { writeResumeTaskArtifact } from "../launch/prompt-artifacts.ts";
import { buildResumePiArgs } from "../launch/resume.ts";
import { buildInteractiveShellCommand, type InteractiveShellCommandInput } from "../launch/shell-command.ts";
import { createZellijCommandSurface } from "../mux/zellij-placement.ts";
import { getZellijShellCommand, resolveZellijTarget } from "../mux/zellij-runtime.ts";
import { createSurface, getMuxBackend, sendShellCommand } from "../mux.ts";
import { resolveResumeHerdrPlacementPolicy, resolveResumeZellijPlacementPolicy } from "./resume-invocation.ts";
import { getDoneSentinelFile } from "../session/session-files.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import type { RunningSubagent } from "../types.ts";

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

export interface ResumeInteractiveDeliveryInput extends ResumeDeliveryInput {
	runtime: { getShellReadyDelayMs(): number };
	displayName: string;
}

/**
 * Background delivery: a detached child with policy-specific stdio, the task
 * (if any) written to stdin, and bounded stdout/stderr tails kept on the
 * running record.
 */
export function deliverResumedBackground(input: ResumeDeliveryInput): void {
	const invocation = getPiInvocation([
		...buildResumePiArgs(input.sessionFile, "background"),
		...input.extensionArgs,
		...input.parityArgs,
	]);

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

	const child = spawn(invocation.command, invocation.args, spawnOptions);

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
}

/**
 * Interactive delivery: place the resumed run on a mux surface (a zellij
 * window when the backend is zellij, an ordinary pane otherwise), hand it the
 * shell command, and dispose of the command capsule when delivery fails.
 */
export async function deliverResumedInteractive(input: ResumeInteractiveDeliveryInput): Promise<void> {
	const surfaceName = input.invocationMetadata?.sessionTitle ?? input.displayName;

	const { zellijContext, zellijTarget, ordinarySurface } = await resolveResumeInteractiveSurface(input, surfaceName);

	const doneSentinelFile = getDoneSentinelFile(input.sessionFile, input.running.id);
	const piArgs = buildResumeInteractivePiArgs(input);
	applyResumeSurfaceEnv(input.resumeEnvVars, zellijTarget, ordinarySurface);

	const shellCommandInput: InteractiveShellCommandInput = {
		cwd: input.resumeCwd ?? undefined,
		piArgs,
		envOverrides: input.resumeEnvVars,
		denyEnv: input.invocationMetadata?.denyEnv,
		doneSentinelFile,
	};

	if (zellijTarget) shellCommandInput.deriveZellijPaneSurface = true;

	const { command, dispose } = buildInteractiveShellCommand(shellCommandInput);

	await deliverResumeShellCommand(input, {
		surfaceName,
		zellijContext,
		zellijTarget,
		ordinarySurface,
		command,
		dispose,
		doneSentinelFile,
	});
}

// Zellij gets a window target; every other backend gets an ordinary pane surface.
async function resolveResumeInteractiveSurface(input: ResumeInteractiveDeliveryInput, surfaceName: string) {
	const backend = getMuxBackend();
	const zellijContext = resolveResumeZellijContext(input.invocationMetadata);
	const zellijTarget = backend === "zellij" ? await resolveZellijTarget() : undefined;

	const ordinarySurface = zellijTarget
		? undefined
		: await createSurface(surfaceName, {
				herdr: resolveResumeHerdrContext(input.invocationMetadata, backend),
				zellij: zellijContext,
			});

	return { zellijContext, zellijTarget, ordinarySurface };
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
	surfaceName: string;
	zellijContext: ReturnType<typeof resolveResumeZellijContext>;
	zellijTarget: Awaited<ReturnType<typeof resolveZellijTarget>> | undefined;
	ordinarySurface: string | undefined;
	command: string;
	dispose: () => void;
	doneSentinelFile: string;
}

async function deliverResumeShellCommand(
	input: ResumeInteractiveDeliveryInput,
	shell: ResumeShellDelivery,
): Promise<void> {
	const { command, dispose } = shell;

	try {
		// ordinarySurface is undefined exactly when zellijTarget exists, so this
		// branch replaces the `?? zellijTarget!` fallback without an assertion.
		const surface = shell.zellijTarget
			? await createZellijCommandSurface(
					shell.surfaceName,
					shell.zellijTarget,
					getZellijShellCommand(command),
					shell.zellijContext,
				)
			: shell.ordinarySurface;

		if (!shell.zellijTarget) {
			const deliveredSurface = requireCreatedResumeSurface(surface);

			await new Promise<void>((settle) => setTimeout(settle, input.runtime.getShellReadyDelayMs()));
			sendShellCommand(deliveredSurface, command);
		}

		input.running.surface = surface;
		input.running.doneSentinelFile = shell.doneSentinelFile;
		input.running.zellijTarget = shell.zellijTarget;
	} catch (error) {
		// Nothing consumed the capsule; do not leave credentials behind.
		dispose();
		throw error;
	}
}

function resolveResumeHerdrContext(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	backend: ReturnType<typeof getMuxBackend>,
): { policy: ReturnType<typeof resolveResumeHerdrPlacementPolicy> } | undefined {
	return backend === "herdr"
		? {
				policy: resolveResumeHerdrPlacementPolicy(invocationMetadata, process.env.PI_SUBAGENT_HERDR_PLACEMENT),
			}
		: undefined;
}

function resolveResumeZellijContext(invocationMetadata: StoredSubagentLaunchMetadata | undefined) {
	const parentPaneId = Number(process.env.ZELLIJ_PANE_ID);

	const configuredZellijPolicy = resolveResumeZellijPlacementPolicy(
		invocationMetadata,
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT,
	);

	return invocationMetadata?.zellijPlacementGroupKey && Number.isInteger(parentPaneId)
		? {
				groupKey: invocationMetadata.zellijPlacementGroupKey,
				parentPaneId,
				policy: configuredZellijPolicy,
			}
		: undefined;
}

function applyResumeSurfaceEnv(
	envVars: Record<string, string>,
	zellijTarget: { sessionName: string } | undefined,
	ordinarySurface: string | undefined,
): void {
	if (zellijTarget) envVars.ZELLIJ_SESSION_NAME = zellijTarget.sessionName;

	if (ordinarySurface) envVars.PI_SUBAGENT_SURFACE = ordinarySurface;
}

/**
 * Migration-added guard: a plain surface must exist by the time the shell
 * command is delivered; there is nothing to send it to otherwise.
 */
function requireCreatedResumeSurface(surface: string | undefined): string {
	if (!surface) throw new Error("The resume surface was not created.");

	return surface;
}

function rememberTail(current: string | undefined, chunk: Buffer | string): string {
	return `${current ?? ""}${chunk.toString()}`.slice(-4000);
}
