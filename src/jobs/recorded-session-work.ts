import type { ChildWorkSource } from "../child-state/child-state-recorder.ts";
import { listJobs, subscribeJobOutput, subscribeJobs } from "./background-jobs.ts";
import { movableInvocations, subscribeForegroundCalls } from "../child-state/foreground-bash-calls.ts";
import { readLogEnd } from "./log/background-job-log.ts";

export const RECORDED_SESSION_WORK: ChildWorkSource = {
	jobs: {
		list: listJobs,
		subscribe: (listener) => {
			const stopStates = subscribeJobs(listener);
			const stopOutput = subscribeJobOutput(listener);

			return () => {
				stopStates();
				stopOutput();
			};
		},
	},
	readLogEnd,
	movableInvocations,
	subscribeForegroundCalls,
};
