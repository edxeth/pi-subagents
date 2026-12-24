import { runningJobCount } from "../jobs/background-jobs.ts";
import { subscribeReportingWork } from "../child-run/durable-turn.ts";
import { outstandingWork } from "../child-run/outstanding-work.ts";

export const cacheWarmingWork = {
	get delegatedRunningCount() {
		return outstandingWork.delegatedRunningCount + runningJobCount();
	},
	subscribeRunning: subscribeReportingWork,
};
