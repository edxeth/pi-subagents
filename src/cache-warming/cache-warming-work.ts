import { runningJobCount } from "../jobs/background-jobs.ts";
import { subscribeReportingWork } from "../child-run/durable-turn.ts";
import { delegatedWorkCount } from "../child-run/outstanding-work.ts";

export const cacheWarmingWork = {
	get delegatedRunningCount() {
		return delegatedWorkCount() + runningJobCount();
	},
	subscribeRunning: subscribeReportingWork,
};
