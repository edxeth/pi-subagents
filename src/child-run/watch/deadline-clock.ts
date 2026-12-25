import { hasSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import type { RunningSubagent } from "../../types.ts";
import { observeChildProgress } from "../timeout/child-progress.ts";
import { armDeadline, type DeadlineTimer } from "../../process/deadline-timer.ts";
import {
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	type DueTimeoutWrapUp,
	type ExpiredTimeoutBudget,
	getSubagentNextDeadlineAt,
	openWrapUpWindow,
} from "../timeout/timeout-budget.ts";

export function createDeadlineClock(
	running: RunningSubagent,
	onExpire: (expired: ExpiredTimeoutBudget) => void,
	onWrapUpDue: (wrapUp: DueTimeoutWrapUp) => void,
) {
	let timer: DeadlineTimer | undefined;
	let disposed = false;

	const arm = () => {
		timer?.clear();
		const deadlineAt = disposed ? undefined : getSubagentNextDeadlineAt(running);
		timer = deadlineAt === undefined ? undefined : armDeadline(deadlineAt, tick, false);
	};

	const tick = () => {
		if (disposed) return;
		const now = Date.now();
		observeChildProgress(running, now);

		const expired = checkSubagentTimeout(running, now);
		const wrapUp = expired ? null : checkSubagentTimeoutWrapUp(running, now);

		// WARNING: the child's own exit record outranks a limit; re-arming on a deadline in the past would spin until the child exits.
		if ((expired || wrapUp) && hasSubagentExitSidecar(running.sessionFile)) return;

		if (expired) {
			running.timeoutExpiry = expired;
			onExpire(expired);
		}

		if (wrapUp) {
			openWrapUpWindow(running, wrapUp);
			onWrapUpDue(wrapUp);
		}

		arm();
	};

	observeChildProgress(running, Date.now());
	arm();

	return {
		tick,
		dispose() {
			disposed = true;
			timer?.clear();
		},
	};
}
