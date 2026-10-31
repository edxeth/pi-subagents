import { runningJobCount } from "./background-jobs.ts";
import { subscribeReportingWork } from "./durable-turn.ts";
import { outstandingWork } from "./outstanding-work.ts";

/**
 * The work a settled parent's prompt cache is kept warm for (ADR 0004): its owned async children
 * (`outstanding-work.ts`) and its running background jobs (ADR 0007). Each ends with a report that starts the
 * parent's next turn, which is what a refresh pays for. A job counts only while it runs, whatever bash runs it; once
 * no such child and no job is left, the count is 0 and every warming decision stops. The change notices are the ones
 * the print-mode durable turn uses for the same children and jobs (`subscribeReportingWork`).
 */
export const cacheWarmingWork = {
	get delegatedRunningCount(): number {
		return outstandingWork.delegatedRunningCount + runningJobCount();
	},
	subscribeRunning: subscribeReportingWork,
};
