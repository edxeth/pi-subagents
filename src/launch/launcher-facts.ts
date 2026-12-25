import { getCacheRoot } from "../cache-paths.ts";
import { launchJobLog } from "../jobs/log/job-log-folders.ts";
import { ownLetterAgent } from "../messaging/message-rules.ts";
import type { ChildLaunchFacts } from "../launch-contract/child-launch-env.ts";

export function launcherFacts() {
	return {
		launcherAgent: ownLetterAgent(),
		launcherPid: process.pid,
		cacheRoot: getCacheRoot(),
		jobLog: launchJobLog(),
	} satisfies Partial<ChildLaunchFacts>;
}
