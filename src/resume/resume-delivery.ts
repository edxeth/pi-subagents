import { startBackgroundChild } from "../launch/process/background-child.ts";
import { getPiInvocation } from "../launch/process/child-command.ts";
import { resolveDenyEnvPatterns } from "../launch/process/child-env.ts";
import { writeResumeTaskArtifact } from "../launch/prompt-artifacts.ts";
import { buildResumePiArgs } from "../session/session-resume.ts";
import { confirmPaneStartedChild } from "../launch/process/spawn-acknowledgement.ts";
import { paneStartError, startChildInPane } from "../launch/process/pane-start.ts";
import { herdrPlacementSetting } from "../mux.ts";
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
	const { running } = input;
	const doneSentinelFile = getDoneSentinelFile(input.sessionFile, running.id);
	let outcome: Awaited<ReturnType<typeof startResumedPane>>;

	try {
		outcome = await startResumedPane(input, doneSentinelFile);
	} catch (error) {
		throw notStarted(error);
	}

	if (outcome.kind === "failed") {
		if (outcome.capsule === undefined) throw notStarted(paneStartError(outcome, "terminal"));

		if (outcome.closeFailure === undefined) throw outcome.error;
		running.startWarning = `Sending the launch command to terminal ${outcome.surface} failed (${outcome.error.message}), and closing that terminal failed too (${outcome.closeFailure}), so the child may run there or may never have started. It is tracked as running until its terminal ends; stop it with subagent_kill if it did not start.`;
	}

	running.surface = outcome.surface;
	running.doneSentinelFile = doneSentinelFile;

	if (!mustConfirmStart(input)) return;

	try {
		await confirmPaneStartedChild({
			doneSentinelFile,
			child: "resumed child",
			owner: `session ${input.sessionFile}`,
			ifUnconfirmed: "it may run",
		});
	} catch (error) {
		throw notStarted(error);
	}
}

function startResumedPane(input: ResumeInteractiveDeliveryInput, doneSentinelFile: string) {
	const { running, invocationMetadata } = input;

	running.herdrPlacementPolicy = resolveResumeHerdrPlacementPolicy(invocationMetadata, herdrPlacementSetting());

	return startChildInPane({
		title: invocationMetadata?.sessionTitle ?? input.displayName,
		placement: {
			policy: running.herdrPlacementPolicy,
			parentClosePolicy: running.parentClosePolicy,
			owner: running.surfaceOwner,
		},
		shellInput: () => ({
			cwd: input.resumeCwd ?? undefined,
			piArgs: buildResumeInteractivePiArgs(input),
			envOverrides: input.resumeEnvVars,
			denyEnv: invocationMetadata?.denyEnv,
			doneSentinelFile,
			acknowledgeSpawn: mustConfirmStart(input),
		}),
	});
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
