import { armDeadline, type DeadlineTimer } from "../../process/deadline-timer.ts";
import { hasSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import type { RunningSubagent } from "../../types.ts";
import { observeChildProgress } from "../timeout/child-progress.ts";
import { createOverdueSignWatch } from "../timeout/overdue-sign-watch.ts";
import { describeRunningWork } from "../timeout/running-work.ts";
import {
	checkSubagentTimeout,
	type ExpiredTimeoutBudget,
	getSubagentNextDeadlineAt,
	reportPhaseDue,
} from "../timeout/timeout-budget.ts";

function withRunningWork(running: RunningSubagent, expired: ExpiredTimeoutBudget, now: number) {
	const runningWork = describeRunningWork(running, now);

	return (runningWork === undefined ? expired : { ...expired, runningWork }) satisfies ExpiredTimeoutBudget;
}

export function createDeadlineClock(running: RunningSubagent, onExpire: (expired: ExpiredTimeoutBudget) => void) {
	let timer: DeadlineTimer | undefined;
	let disposed = false;
	const watchOverdueSign = createOverdueSignWatch(running);

	const arm = () => {
		timer?.clear();
		const deadlineAt = disposed ? undefined : getSubagentNextDeadlineAt(running, Date.now());
		timer = deadlineAt === undefined ? undefined : armDeadline(deadlineAt, tick, false);
	};

	const tick = () => {
		if (disposed) return;
		const now = Date.now();
		observeChildProgress(running, now);
		watchOverdueSign(now);

		const expired = checkSubagentTimeout(running, now);
		const opensReportPhase = reportPhaseDue(running, now);
		const overdue = running.signOfLifeOverdueMs !== undefined;

		// WARNING: the child's own exit record outranks a limit; re-arming on a deadline in the past would spin until the child exits.
		if ((expired || opensReportPhase || overdue) && hasSubagentExitSidecar(running.sessionFile)) {
			running.signOfLifeMissingSince = undefined;

			return;
		}

		if (opensReportPhase) running.reportPhaseOpen = true;

		if (expired) {
			running.timeoutExpiry = withRunningWork(running, expired, now);
			onExpire(running.timeoutExpiry);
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
			running.signOfLifeMissingSince = undefined;
			running.signOfLifeOverdueMs = undefined;
		},
	};
}
