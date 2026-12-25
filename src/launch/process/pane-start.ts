import { setTimeout as delay } from "node:timers/promises";
import { placeChildInSurface } from "../../launch-contract/child-launch-env.ts";
import type { SurfaceOptions } from "../../mux/herdr-core-placement.ts";
import { closeSurface, createSurface, sendShellCommand } from "../../mux.ts";
import { type CapsuleWithdrawal, withdrawEnvCapsule } from "./env-capsule.ts";
import {
	buildInteractiveShellCommand,
	type InteractiveShellCommand,
	type InteractiveShellCommandInput,
} from "./shell-command.ts";
import { getShellReadyDelayMs } from "./shell-ready-delay.ts";
import { type LaunchFiles, SYSTEM_LAUNCH_FILES } from "./spawn-acknowledgement.ts";

export interface PaneChildStart {
	title: string;
	placement: SurfaceOptions;
	shellInput(surface: string): InteractiveShellCommandInput;
	beforeSend?(surface: string, shell: InteractiveShellCommand): void;
	keepsUnbuiltPane?: true;
	launchFiles?: LaunchFiles;
	signal?: AbortSignal;
}

export interface FailedPaneStart {
	kind: "failed";
	surface: string;
	error: Error;
	capsule: CapsuleWithdrawal | undefined;
	closeFailure: string | undefined;
}

type PaneStartOutcome = { kind: "started"; surface: string } | FailedPaneStart;

function closeFailedPane(surface: string) {
	try {
		closeSurface(surface);

		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function takeBackCapsule(shell: InteractiveShellCommand, files: LaunchFiles) {
	const withdrawal = withdrawEnvCapsule(shell.capsulePath, files);

	shell.dispose();

	return withdrawal;
}

// WARNING: a failure without a capsule came before the command existed, so no child can run; with one, only a withdrawn capsule proves that.
export async function startChildInPane(start: PaneChildStart) {
	const surface = await createSurface(start.title, start.placement);
	let shell: InteractiveShellCommand | undefined;

	try {
		const input = start.shellInput(surface);
		placeChildInSurface(input.envOverrides, surface);
		shell = buildInteractiveShellCommand(input);
		await delay(getShellReadyDelayMs(), undefined, { signal: start.signal });
		start.beforeSend?.(surface, shell);
		sendShellCommand(surface, shell.command);
	} catch (error) {
		const capsule = shell && takeBackCapsule(shell, start.launchFiles ?? SYSTEM_LAUNCH_FILES);
		const closes = shell !== undefined || !start.keepsUnbuiltPane;

		return {
			kind: "failed",
			surface,
			error: error instanceof Error ? error : new Error(String(error)),
			capsule,
			closeFailure: closes ? closeFailedPane(surface) : undefined,
		} satisfies PaneStartOutcome;
	}

	return { kind: "started", surface } satisfies PaneStartOutcome;
}

export function paneStartError({ error, surface, closeFailure }: FailedPaneStart, pane: string, cause = error) {
	if (closeFailure === undefined) return cause;

	return new Error(`${cause.message}; closing the ${pane} ${surface} also failed: ${closeFailure}`, { cause });
}
