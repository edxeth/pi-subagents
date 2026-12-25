import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "../launch-contract/child-launch-env.ts";
import type { SweepNotify } from "../worktree/lifecycle/worktree-leftover-sweep.ts";

async function runLeftoverJobSweep(cwd: string, notify: SweepNotify) {
	try {
		const { formatJobSweepNotice, isEmptyJobSweepNotice, sweepLeftoverJobs } =
			await import("./background-job-sweep.ts");

		const notice = await sweepLeftoverJobs({ cwd });

		if (isEmptyJobSweepNotice(notice)) return;

		const unsettled = notice.kept.length > 0 || notice.stopped.some((item) => !item.seenStopped);

		notify(formatJobSweepNotice(notice), unsettled ? "warning" : "info");
	} catch (error) {
		notify(
			`The background job sweep in ${cwd} failed: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
	}
}

export function scheduleLeftoverJobSweep(ctx: ExtensionContext, notify: SweepNotify) {
	if (isSubagentChildEnvironment()) return;
	const { cwd } = ctx;

	setTimeout(() => {
		void runLeftoverJobSweep(cwd, notify);
	}, 0);
}
