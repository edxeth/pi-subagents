import { hasSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import type { RunningSubagent } from "../../types.ts";
import {
	observeAnswerWait,
	observeProgressSidecar,
	observeSessionGrowth,
} from "../../observe/child-progress-observer.ts";
import {
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	type DueTimeoutWrapUp,
	type ExpiredTimeoutBudget,
	getSubagentNextDeadlineAt,
} from "../timeout/timeout-budget.ts";

export type CloseInteractiveSurface = (abortOnFailure: boolean) => void;

interface InteractiveDeadlineClock {
	tick: () => void;
	dispose: () => void;
}

function observeSessionProgress(running: RunningSubagent, now: number) {
	if (!running.timeoutBudget?.idleTimeoutSeconds) return;
	observeSessionGrowth(running, now);
	observeProgressSidecar(running, now);
	observeAnswerWait(running, now);
}

function tickDeadlineClock(
	running: RunningSubagent,
	onExpire: (expired: ExpiredTimeoutBudget) => void,
	onWrapUpDue: (wrapUp: DueTimeoutWrapUp) => void,
	arm: () => void,
) {
	const now = Date.now();
	observeSessionProgress(running, now);

	const expired = checkSubagentTimeout(running, now);

	if (expired) {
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

export function createInteractiveDeadlineClock(
	running: RunningSubagent,
	onExpire: (expired: ExpiredTimeoutBudget) => void,
	onWrapUpDue: (wrapUp: DueTimeoutWrapUp) => void,
) {
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;

	const arm = () => {
		if (deadlineTimer) clearTimeout(deadlineTimer);

		if (disposed) {
			deadlineTimer = undefined;

			return;
		}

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

	const tick = () => {
		if (!disposed) tickDeadlineClock(running, onExpire, onWrapUpDue, arm);
	};

	observeSessionProgress(running, Date.now());
	arm();

	return {
		tick,
		dispose: () => {
			disposed = true;

			if (deadlineTimer) clearTimeout(deadlineTimer);
			deadlineTimer = undefined;
		},
	} satisfies InteractiveDeadlineClock;
}
