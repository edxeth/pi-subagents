import type { RunningSubagent } from "../../types.ts";
import { checkSubagentTimeout, getSubagentHardDeadlineAt, type ExpiredTimeoutBudget } from "./timeout-budget.ts";

type TimeoutRestartOutcome =
	| { kind: "started" }
	| { kind: "cancelled" }
	| { kind: "timedOut"; expiry: ExpiredTimeoutBudget };

export interface TimeoutRestartRuntime {
	restart(running: RunningSubagent, signal: AbortSignal): Promise<void>;
	stopStarted(running: RunningSubagent): Promise<void>;
	// WARNING: after this aborts, the parent no longer owns the deadline: nothing stops or aborts the restart for it.
	handedOff?: AbortSignal;
}

export async function startTimeoutWrapUpWithinDeadline(
	running: RunningSubagent,
	parentSignal: AbortSignal,
	runtime: TimeoutRestartRuntime,
) {
	const hardDeadlineAt = getSubagentHardDeadlineAt(running);
	const restartAbort = new AbortController();
	let deadlineReached = false;
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const abortFromParent = () => restartAbort.abort(parentSignal.reason);
	parentSignal.addEventListener("abort", abortFromParent, { once: true });

	if (parentSignal.aborted) restartAbort.abort(parentSignal.reason);

	const handOff = () => {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		deadlineTimer = undefined;
	};

	runtime.handedOff?.addEventListener("abort", handOff, { once: true });

	if (hardDeadlineAt !== undefined) {
		const delay = hardDeadlineAt - Date.now();

		if (delay <= 0) {
			deadlineReached = true;
			restartAbort.abort(new Error("The original sub-agent hard deadline was reached during wrap-up restart."));
		} else {
			deadlineTimer = setTimeout(() => {
				if (runtime.handedOff?.aborted) return;
				deadlineReached = true;
				restartAbort.abort(new Error("The original sub-agent hard deadline was reached during wrap-up restart."));
			}, delay);
			deadlineTimer.unref?.();
		}
	}

	const stopStarted = async () => {
		try {
			await runtime.stopStarted(running);
		} catch {}
	};

	const resolveInterruptedOutcome = async () => {
		if (runtime.handedOff?.aborted) return null;

		if (parentSignal.aborted) {
			await stopStarted();

			return { kind: "cancelled" } satisfies TimeoutRestartOutcome;
		}

		const expiry = checkSubagentTimeout(
			running,
			deadlineReached && hardDeadlineAt !== undefined ? Math.max(Date.now(), hardDeadlineAt) : Date.now(),
		);

		if (deadlineReached || expiry) {
			const resolvedExpiry = expiry ?? checkSubagentTimeout(running, hardDeadlineAt ?? Date.now());

			if (!resolvedExpiry) return null;
			running.timeoutExpiry = resolvedExpiry;
			await stopStarted();

			return { kind: "timedOut", expiry: resolvedExpiry } satisfies TimeoutRestartOutcome;
		}

		return null;
	};

	try {
		const beforeStart = await resolveInterruptedOutcome();

		if (beforeStart) return beforeStart;
		await runtime.restart(running, restartAbort.signal);

		return (await resolveInterruptedOutcome()) ?? ({ kind: "started" } satisfies TimeoutRestartOutcome);
	} catch (error) {
		const interrupted = await resolveInterruptedOutcome();

		if (interrupted) return interrupted;
		throw error;
	} finally {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		parentSignal.removeEventListener("abort", abortFromParent);
		runtime.handedOff?.removeEventListener("abort", handOff);
	}
}
