import { rmSync } from "node:fs";
import { forgetLauncherLink } from "../../launch/process/launcher-link.ts";
import { traceSubagentLaunch } from "../../trace.ts";
import { consumeSubagentExitSignal } from "../../session/exit-sidecar.ts";
import type { PollResult } from "../../mux/poll.ts";
import { getInteractiveProcessFile, getSpawnedMarkerFile } from "../../session/interactive-process.ts";
import type { SubagentOutput } from "../../session/session.ts";
import type { RunningSubagent } from "../../types.ts";
import { createDeadlineClock } from "./deadline-clock.ts";
import { InteractiveWatchDetachedError, waitForInteractiveExit } from "./interactive-exit-wait.ts";
import { cancelledResult, exitResult, limitStopResult, type RunExit, watchErrorResult } from "./run-result.ts";
import { type Generation, type RunWatchRuntime, watchRun } from "./run-watch.ts";

export interface InteractiveWatchRuntime extends RunWatchRuntime {
	closeRunningSurface(running: RunningSubagent): Promise<void>;
	waitForExit?: typeof waitForInteractiveExit;
}

const LIMIT_CLOSE_DELAYS_MS = [0, 250, 1000];

async function closePaneForLimit(running: RunningSubagent, runtime: InteractiveWatchRuntime, onFailure?: () => void) {
	const surface = running.surface;

	if (!surface) return;

	for (const [index, delayMs] of LIMIT_CLOSE_DELAYS_MS.entries()) {
		// oxlint-disable-next-line eslint/no-await-in-loop -- Retry with backoff: each attempt follows the previous delay and failure.
		if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));

		if (running.surface !== surface) return;

		try {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Retry: a new close attempt only follows a failed one.
			await runtime.closeRunningSurface(running);
			running.timeoutKillFailed = false;

			return;
		} catch (error) {
			traceSubagentLaunch("interactive.timeout.closeFailed", {
				name: running.name,
				surface,
				attempt: index + 1,
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
	}

	running.timeoutKillFailed = true;
	onFailure?.();
}

function removeDoneSentinel(running: RunningSubagent) {
	const { doneSentinelFile } = running;

	if (!doneSentinelFile) return;
	forgetLauncherLink(doneSentinelFile);

	try {
		rmSync(doneSentinelFile, { force: true });
		rmSync(getInteractiveProcessFile(doneSentinelFile), { force: true });
		rmSync(getSpawnedMarkerFile(doneSentinelFile), { force: true });
	} catch (error) {
		traceSubagentLaunch("interactive.sentinel.removeFailed", {
			name: running.name,
			doneSentinelFile,
			errorMessage: error instanceof Error ? error.message : String(error),
		});
	}
}

async function closeEndedPane(running: RunningSubagent, runtime: InteractiveWatchRuntime) {
	const surface = running.surface;
	removeDoneSentinel(running);

	try {
		await runtime.closeRunningSurface(running);
	} catch (error) {
		running.stopUnprovenReason = `closing its pane ${surface ?? "(unknown)"} failed: ${error instanceof Error ? error.message : String(error)}`;
	}

	// WARNING: the shell of a closing pane can still write its done marker.
	removeDoneSentinel(running);
}

function tracePaneExit(running: RunningSubagent, surface: string, seen: PollResult) {
	traceSubagentLaunch("interactive.watch.pollResult", {
		name: running.name,
		surface,
		sessionFile: running.sessionFile,
		reason: seen.reason,
		exitCode: seen.exitCode,
		outputTokens: seen.outputTokens,
		contextTokens: seen.contextTokens,
		completionReason: seen.completionReason,
		pingName: seen.ping?.name,
		pingMessage: seen.ping?.message,
		errorMessage: seen.errorMessage,
	});
}

async function watchPaneGeneration(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	{ cancelled, detached, end }: Generation,
) {
	const { surface, sessionFile, doneSentinelFile } = running;

	if (!surface) throw new Error("watchSubagent called on a background agent (no surface)");
	let limitClosedPane = false;

	const clock = createDeadlineClock(
		running,
		() => {
			limitClosedPane = true;
			void closePaneForLimit(running, runtime, () => running.abortController?.abort());
		},
		() => {
			limitClosedPane = true;
			void closePaneForLimit(running, runtime);
		},
	);

	try {
		traceSubagentLaunch("interactive.watch.start", {
			name: running.name,
			surface,
			sessionFile,
			signalAborted: cancelled.aborted,
		});

		const seen = await (runtime.waitForExit ?? waitForInteractiveExit)(surface, cancelled, {
			sessionFile,
			doneSentinelFile,
			onTick: clock.tick,
			detach: detached,
		});

		tracePaneExit(running, surface, seen);
		const record = seen.reason === "sentinel" ? consumeSubagentExitSignal(sessionFile) : seen;

		const exit: RunExit = {
			code: seen.exitCode,
			record,
			childAsked: !limitClosedPane && record?.reason === "ping",
			withoutReport: () =>
				({
					summary:
						seen.exitCode !== 0 ? `Sub-agent exited with code ${seen.exitCode}` : "Sub-agent exited without output",
					summarySource: "runtime",
				}) satisfies SubagentOutput,
		};

		const outcome = end({
			childAsked: exit.childAsked,
			processesMayRun: false,
			result: () => exitResult(running, exit),
		});

		await closeEndedPane(running, runtime);

		return outcome;
	} catch (error) {
		if (error instanceof InteractiveWatchDetachedError) {
			if (doneSentinelFile) forgetLauncherLink(doneSentinelFile);

			return { kind: "detached" } as const;
		}

		const errorMessage = error instanceof Error ? error.message : String(error);
		traceSubagentLaunch("interactive.watch.error", {
			name: running.name,
			surface,
			sessionFile,
			errorMessage,
			signalAborted: cancelled.aborted,
		});

		await closeEndedPane(running, runtime);

		return end({
			childAsked: false,
			processesMayRun: false,
			result() {
				if (running.timeoutExpiry) return limitStopResult(running, running.timeoutExpiry);

				return cancelled.aborted ? cancelledResult(running) : watchErrorResult(running, errorMessage);
			},
		});
	} finally {
		clock.dispose();
	}
}

export function watchSubagentWithRuntime(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
) {
	return watchRun(running, runtime, signal, {
		detachesDuringRestart: false,
		watchGeneration: (generation) => watchPaneGeneration(running, runtime, generation),
		async stopStarted() {
			try {
				await runtime.closeRunningSurface(running);
			} catch {
				running.timeoutKillFailed = true;
			}
		},
	});
}
