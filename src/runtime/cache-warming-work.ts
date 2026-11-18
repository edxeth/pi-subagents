import { runningJobCount } from "./background-jobs.ts";
import { subscribeReportingWork } from "./durable-turn.ts";
import { outstandingWork } from "./outstanding-work.ts";

export const cacheWarmingWork = {
	get delegatedRunningCount() {
		return outstandingWork.delegatedRunningCount + runningJobCount();
	},
	subscribeRunning: subscribeReportingWork,
};
