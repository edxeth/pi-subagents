import { hasSubagentExitSidecar } from "../session/exit-sidecar.ts";
import type { RunningSubagent } from "../types.ts";
import { observeAnswerWait, observeProgressSidecar, observeSessionGrowth } from "./child-progress-observer.ts";
import {
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	type DueTimeoutWrapUp,
	type ExpiredTimeoutBudget,
	getSubagentNextDeadlineAt,
} from "./timeout-budget.ts";

/** Close the watched surface after a deadline decision; `true` hard-aborts. */
export type CloseInteractiveSurface = (abortOnFailure: boolean) => void;

export interface InteractiveDeadlineClock {
	/** One polling tick: read child progress, then enforce the deadlines. */
	tick: () => void;
	/** Clear the armed deadline timer. */
	dispose: () => void;
}

/** Fold the child's progress sources, and its declared wait for an answer, into the runtime progress clocks. */
function observeSessionProgress(running: RunningSubagent, now: number): void {
	observeSessionGrowth(running, now);
	observeProgressSidecar(running, now);
	observeAnswerWait(running, now);
}

/** One deadline inspection: a spent hard budget closes the surface for good,
 * a due wrap-up opens the report-only window, and the next deadline is armed. */
function tickDeadlineClock(
	running: RunningSubagent,
	onExpire: (expired: ExpiredTimeoutBudget) => void,
	onWrapUpDue: (wrapUp: DueTimeoutWrapUp) => void,
	arm: () => void,
): void {
	const now = Date.now();
	observeSessionProgress(running, now);

	const expired = checkSubagentTimeout(running, now);

	if (expired) {
		// A child that already published its own outcome finished on its own
		// terms; the deadline it crossed while exiting is not a runaway, and
		// the already-past deadline must not rearm itself into a hot loop.
		if (hasSubagentExitSidecar(running.sessionFile)) return;

		running.timeoutExpiry = expired;
		onExpire(expired);
		arm();

		return;
	}

	const wrapUp = checkSubagentTimeoutWrapUp(running, now);

	if (wrapUp && !running.timeoutWrapUpMode && !hasSubagentExitSidecar(running.sessionFile)) {
		onWrapUpDue(wrapUp);
	}

	arm();
}

/**
 * Arm the next hard/soft deadline timer for an interactive generation.
 * Owns the single live timer; dispose before the generation's result is
 * returned so no tick fires into a settled watch.
 */
export function createInteractiveDeadlineClock(
	running: RunningSubagent,
	onExpire: (expired: ExpiredTimeoutBudget) => void,
	onWrapUpDue: (wrapUp: DueTimeoutWrapUp) => void,
): InteractiveDeadlineClock {
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

	const arm = (): void => {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		const deadlineAt = getSubagentNextDeadlineAt(running);

		if (deadlineAt === undefined) {
			deadlineTimer = undefined;

			return;
		}

		deadlineTimer = setTimeout(
			() => {
				deadlineTimer = undefined;
				tick();
			},
			Math.max(1, deadlineAt - Date.now()),
		);
		deadlineTimer.unref?.();
	};

	const tick = (): void => tickDeadlineClock(running, onExpire, onWrapUpDue, arm);

	arm();

	return {
		tick,
		dispose: () => {
			if (deadlineTimer) clearTimeout(deadlineTimer);
		},
	};
}
