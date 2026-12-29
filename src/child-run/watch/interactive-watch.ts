import { rmSync } from "node:fs";
import { forgetLauncherLink } from "../../process/launcher-link.ts";
import { STOP_ESCALATION_MS } from "../../process/process-group-stop.ts";
import { traceSubagentLaunch } from "../../trace.ts";
import { consumeSubagentExitSignal } from "../../session/exit-sidecar.ts";
import type { PollResult } from "../../mux/poll.ts";
import { getInteractiveProcessFile, getSpawnedMarkerFile } from "../../session/interactive-process.ts";
import type { SubagentOutput } from "../../session/session.ts";
import type { RunningSubagent } from "../../types.ts";
import { createDeadlineClock } from "./deadline-clock.ts";
import { InteractiveWatchDetachedError, waitForInteractiveExit } from "./interactive-exit-wait.ts";
import {
	cancelledResult,
	childAsked,
	decideReportPhase,
	exitResult,
	limitStopResult,
	type RunExit,
	watchErrorResult,
} from "./run-result.ts";
import { type RunEnd, watchRun } from "./run-watch.ts";

export interface InteractiveWatchRuntime {
	closeRunningSurface(running: RunningSubagent): Promise<void>;
	waitForExit?: typeof waitForInteractiveExit;
}

const LIMIT_CLOSE_DELAYS_MS = [0, 250, 1000];

const LAUNCHER_REPORT_MARGIN_MS = 3000;

async function closePaneForLimit(running: RunningSubagent, runtime: InteractiveWatchRuntime) {
	const surface = running.surface;

	if (!surface) return true;

	for (const [index, delayMs] of LIMIT_CLOSE_DELAYS_MS.entries()) {
		// oxlint-disable-next-line eslint/no-await-in-loop -- Retry with backoff: each attempt follows the previous delay and failure.
		if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));

		if (running.surface !== surface) return true;

		try {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Retry: a new close attempt only follows a failed one.
			await runtime.closeRunningSurface(running);

			return true;
		} catch (error) {
			traceSubagentLaunch("interactive.timeout.closeFailed", {
				name: running.name,
				surface,
				attempt: index + 1,
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return false;
}

// WARNING: a closed pane proves no stop: a linked launcher that never reports its child's end would keep the watch, and a parent that waits for it, open for ever.
function createLimitStop(running: RunningSubagent, runtime: InteractiveWatchRuntime) {
	let reportTimer: ReturnType<typeof setTimeout> | undefined;
	let ended = false;

	const settleUnconfirmed = () => {
		running.timeoutKillFailed = true;
		running.abortController?.abort();
	};

	return {
		async stop() {
			const closed = await closePaneForLimit(running, runtime);

			if (ended) return;

			if (closed) reportTimer = setTimeout(settleUnconfirmed, STOP_ESCALATION_MS + LAUNCHER_REPORT_MARGIN_MS);
			else settleUnconfirmed();
		},
		dispose() {
			ended = true;
			clearTimeout(reportTimer);
		},
	};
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

async function watchPane(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	cancelled: AbortSignal,
	detached: AbortSignal,
) {
	const { surface, sessionFile, doneSentinelFile } = running;

	if (!surface) throw new Error("watchSubagent called on a background agent (no surface)");
	let limitClosedPane = false;
	const limitStop = createLimitStop(running, runtime);

	const clock = createDeadlineClock(running, () => {
		limitClosedPane = true;
		void limitStop.stop();
	});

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

		decideReportPhase(running, record);

		const exit: RunExit = {
			code: seen.exitCode,
			record,
			childAsked: !limitClosedPane && childAsked(running, record),
			withoutReport: () =>
				({
					summary:
						seen.exitCode !== 0 ? `Sub-agent exited with code ${seen.exitCode}` : "Sub-agent exited without output",
					summarySource: "runtime",
				}) satisfies SubagentOutput,
		};

		const result = exitResult(running, exit);

		await closeEndedPane(running, runtime);

		return { kind: "result", result } satisfies RunEnd;
	} catch (error) {
		if (error instanceof InteractiveWatchDetachedError) {
			if (doneSentinelFile) forgetLauncherLink(doneSentinelFile);

			return { kind: "detached" } satisfies RunEnd;
		}

		decideReportPhase(running, null);
		const errorMessage = error instanceof Error ? error.message : String(error);
		traceSubagentLaunch("interactive.watch.error", {
			name: running.name,
			surface,
			sessionFile,
			errorMessage,
			signalAborted: cancelled.aborted,
		});

		await closeEndedPane(running, runtime);

		if (running.timeoutExpiry) {
			return { kind: "result", result: limitStopResult(running, running.timeoutExpiry) } satisfies RunEnd;
		}

		return {
			kind: "result",
			result: cancelled.aborted ? cancelledResult(running) : watchErrorResult(running, errorMessage),
		} satisfies RunEnd;
	} finally {
		clock.dispose();
		limitStop.dispose();
	}
}

export function watchSubagentWithRuntime(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
) {
	return watchRun(running, (detached) => watchPane(running, runtime, signal, detached));
}
