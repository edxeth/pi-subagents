import { followLauncher, type LauncherState } from "../../launch/process/launcher-link.ts";
import {
	consumeSubagentExitSignal,
	pollForExit,
	type PollResult,
	readDoneSentinel,
	readSubagentExitSignal,
} from "../../mux/poll.ts";
import { getSubagentExitSidecarPath } from "../../session/exit-sidecar.ts";
import { type FolderFileWatch, watchFileInFolder } from "./folder-file-watch.ts";

const LAUNCHER_LINK_GRACE_MS = 5000;

const FALLBACK_POLL_INTERVAL_MS = 1000;

export class InteractiveWatchDetachedError extends Error {
	constructor() {
		super("The parent stopped watching a child that keeps running.");
		this.name = "InteractiveWatchDetachedError";
	}
}

export interface InteractiveExitWaitOptions {
	sessionFile: string;
	doneSentinelFile?: string;
	onTick?: (elapsed: number) => void;
	linkGraceMs?: number;
	pollForExit?: typeof pollForExit;
	detach?: AbortSignal;
}

function launcherOutcome(state: LauncherState) {
	if (state.kind !== "gone") return undefined;

	if (state.exitCode !== undefined) return { reason: "sentinel", exitCode: state.exitCode } satisfies PollResult;

	return {
		reason: "error",
		exitCode: 1,
		errorMessage: "Interactive child process exited without a completion signal.",
	} satisfies PollResult;
}

export function waitForInteractiveExit(surface: string, signal: AbortSignal, options: InteractiveExitWaitOptions) {
	return new Promise<PollResult>((resolve, reject) => {
		const { sessionFile, doneSentinelFile } = options;
		let recordWatch: FolderFileWatch | undefined;
		let sentinelWatch: FolderFileWatch | undefined;
		let graceTimer: ReturnType<typeof setTimeout> | undefined;
		let fallback: AbortController | undefined;
		let recordPoll: ReturnType<typeof setInterval> | undefined;
		let fallbackStays = false;
		let settled = false;
		let launcher: ReturnType<typeof followLauncher>;

		// WARNING: while the launcher is linked its child still runs, and only the child's exit record settles: a closed pane's shell writes its done marker, and the screen, a gone pid or a failed terminal read can show an end, before the child has written that record.
		const childStillRuns = () => launcher?.state().kind === "linked";

		const stopFallback = () => {
			fallback?.abort();
			fallback = undefined;
		};

		const stopPreLinkWatch = () => {
			clearTimeout(graceTimer);
			sentinelWatch?.close();

			if (!fallbackStays) stopFallback();
		};

		const onAbort = () => fail(new Error("Aborted while waiting for subagent to finish"));

		const settle = (finish: () => void) => {
			if (settled) return;
			settled = true;
			stopPreLinkWatch();
			stopFallback();
			clearInterval(recordPoll);
			recordWatch?.close();
			launcher?.stop();
			signal.removeEventListener("abort", onAbort);
			options.detach?.removeEventListener("abort", onDetach);
			finish();
		};

		// WARNING: a detached wait rejects with InteractiveWatchDetachedError, never with a cancellation: a child that outlives its parent gets no closed pane, but its spawn slot and link must be freed.
		function onDetach() {
			settle(() => reject(new InteractiveWatchDetachedError()));
		}

		function fail(error: Error) {
			settle(() => reject(error));
		}

		const readEndWithoutRecord = () => {
			if (childStillRuns()) return undefined;

			return (
				(doneSentinelFile ? readDoneSentinel(doneSentinelFile) : null) ??
				(launcher ? launcherOutcome(launcher.state()) : undefined)
			);
		};

		// WARNING: settle only here, and never consume a record before settling on it: a second destructive reader turned a child's error into success.
		const decide = (observed?: PollResult) => {
			if (settled) return;

			try {
				const outcome =
					consumeSubagentExitSignal(sessionFile) ?? readEndWithoutRecord() ?? (childStillRuns() ? undefined : observed);

				if (outcome) settle(() => resolve(outcome));
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		};

		const check = () => decide();

		const startRecordPoll = () => {
			if (recordPoll) return;
			const start = Date.now();

			recordPoll = setInterval(() => {
				check();

				if (!settled) options.onTick?.(Math.floor((Date.now() - start) / 1000));
			}, FALLBACK_POLL_INTERVAL_MS);
			recordPoll.unref();
		};

		const startFallback = () => {
			if (settled || fallback) return;

			if (childStillRuns()) {
				if (fallbackStays) startRecordPoll();

				return;
			}

			const controller = new AbortController();
			fallback = controller;
			const current = () => !settled && !controller.signal.aborted;

			(options.pollForExit ?? pollForExit)(surface, controller.signal, {
				interval: FALLBACK_POLL_INTERVAL_MS,
				doneSentinelFile,
				readOutcome: () => readSubagentExitSignal(sessionFile) ?? readEndWithoutRecord() ?? null,
				onTick: (elapsed) => {
					if (current()) options.onTick?.(elapsed);
				},
			}).then(
				(result) => (current() ? decide(result) : undefined),
				(error) => {
					if (!current()) return;
					decide();
					fail(error instanceof Error ? error : new Error(String(error)));
				},
			);
		};

		const keepFallback = () => {
			fallbackStays = true;
			startFallback();
		};

		const onWatchLost = () => {
			check();
			keepFallback();
		};

		launcher = doneSentinelFile
			? followLauncher(doneSentinelFile, (state) => {
					if (state.kind !== "waiting") stopPreLinkWatch();

					if (state.kind === "linked") {
						stopFallback();
						startFallback();
					}

					check();
				})
			: undefined;

		if (signal.aborted) return onAbort();

		if (options.detach?.aborted) return onDetach();
		signal.addEventListener("abort", onAbort, { once: true });
		options.detach?.addEventListener("abort", onDetach, { once: true });

		recordWatch = watchFileInFolder(getSubagentExitSidecarPath(sessionFile), check, onWatchLost);

		if (!settled && doneSentinelFile && launcher?.state().kind === "waiting") {
			sentinelWatch = watchFileInFolder(doneSentinelFile, check, onWatchLost);
		}

		check();

		if (settled) return;

		if (!launcher) keepFallback();
		else if (launcher.state().kind === "waiting") {
			graceTimer = setTimeout(startFallback, options.linkGraceMs ?? LAUNCHER_LINK_GRACE_MS);
			graceTimer.unref();
		}
	});
}
