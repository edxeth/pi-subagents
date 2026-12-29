import { childClockStepMs, signOfLifeDueAt } from "../../launch-contract/limit-instants.ts";
import type { RunningSubagent } from "../../types.ts";
import { lastSignOfLifeAt } from "./timeout-budget.ts";

const LONGEST_COUNTED_STEP_MS = 1500;

const LATE_LOOK_MS = 4000;

const CATCH_UP_STEPS = 1.5;

// WARNING: only time in which this process looked counts towards the stop of a frozen child: after a computer slept, every sign of life is overdue at once, and a healthy child needs a moment to write one (ADR 0012).
export function createOverdueSignWatch(running: RunningSubagent) {
	let silentSince: number | undefined;
	let lookedAt = 0;

	return (now: number) => {
		const idleTimeoutSeconds = running.timeoutBudget?.idleTimeoutSeconds;
		const lastSignAt = lastSignOfLifeAt(running);
		const dueAt = idleTimeoutSeconds ? signOfLifeDueAt(lastSignAt, idleTimeoutSeconds) : Number.POSITIVE_INFINITY;

		if (now < dueAt) {
			silentSince = undefined;
			running.signOfLifeOverdueMs = undefined;
			running.signOfLifeMissingSince = undefined;

			return;
		}

		const step = Math.min(Math.max(now - lookedAt, 0), LONGEST_COUNTED_STEP_MS);
		const watchedMs = silentSince === lastSignAt ? (running.signOfLifeOverdueMs ?? 0) + step : 0;
		const unwatchedMs = now - dueAt - watchedMs;
		const caughtUp = watchedMs >= CATCH_UP_STEPS * childClockStepMs(idleTimeoutSeconds ?? null);

		silentSince = lastSignAt;
		lookedAt = now;
		running.signOfLifeOverdueMs = watchedMs;
		running.signOfLifeMissingSince = unwatchedMs <= LATE_LOOK_MS || caughtUp ? lastSignAt : undefined;
	};
}
