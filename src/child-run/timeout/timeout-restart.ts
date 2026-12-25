import { traceSubagentLaunch } from "../../trace.ts";
import type { RunningSubagent } from "../../types.ts";
import { armDeadline } from "../../process/deadline-timer.ts";
import { checkSubagentTimeout, getSubagentHardDeadlineAt, type ExpiredTimeoutBudget } from "./timeout-budget.ts";

type TimeoutRestartOutcome =
	| { kind: "started" }
	| { kind: "cancelled" }
	| { kind: "timedOut"; expiry: ExpiredTimeoutBudget };

export interface TimeoutRestartRuntime {
	restart: (running: RunningSubagent, signal: AbortSignal) => Promise<void>;
	stopStarted: (running: RunningSubagent) => Promise<void>;
	// WARNING: after this aborts, the parent no longer owns the deadline: nothing stops or aborts the restart for it.
	handedOff: AbortSignal;
}

export async function startTimeoutWrapUpWithinDeadline(
	running: RunningSubagent,
	parentSignal: AbortSignal,
	{ restart, stopStarted, handedOff }: TimeoutRestartRuntime,
) {
	const restartAbort = new AbortController();
	const hardDeadlineAt = getSubagentHardDeadlineAt(running);

	const abortAtDeadline = () =>
		restartAbort.abort(new Error("The original sub-agent hard deadline was reached during wrap-up restart."));

	const deadlinePassed = hardDeadlineAt !== undefined && hardDeadlineAt <= Date.now();

	const deadline =
		hardDeadlineAt === undefined || deadlinePassed ? undefined : armDeadline(hardDeadlineAt, abortAtDeadline, false);

	// WARNING: abort a passed deadline here, not through armDeadline: its first check runs on a later timer turn, after the restart began.
	if (deadlinePassed) abortAtDeadline();

	const abortFromParent = () => restartAbort.abort(parentSignal.reason);
	const handOff = () => deadline?.clear();
	parentSignal.addEventListener("abort", abortFromParent, { once: true });
	handedOff.addEventListener("abort", handOff, { once: true });

	if (parentSignal.aborted) abortFromParent();

	const interruption = async () => {
		if (handedOff.aborted) return undefined;
		const expiry = parentSignal.aborted ? null : checkSubagentTimeout(running, Date.now());

		if (!parentSignal.aborted && !expiry) return undefined;

		if (expiry) running.timeoutExpiry = expiry;

		try {
			await stopStarted(running);
		} catch (error) {
			traceSubagentLaunch("timeout.restart.stopFailed", {
				name: running.name,
				sessionFile: running.sessionFile,
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}

		return (expiry ? { kind: "timedOut", expiry } : { kind: "cancelled" }) satisfies TimeoutRestartOutcome;
	};

	try {
		const beforeStart = await interruption();

		if (beforeStart) return beforeStart;
		await restart(running, restartAbort.signal);

		return (await interruption()) ?? ({ kind: "started" } satisfies TimeoutRestartOutcome);
	} catch (error) {
		const interrupted = await interruption();

		if (interrupted) return interrupted;
		throw error;
	} finally {
		deadline?.clear();
		parentSignal.removeEventListener("abort", abortFromParent);
		handedOff.removeEventListener("abort", handOff);
	}
}
