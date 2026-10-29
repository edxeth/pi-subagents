import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "./orchestrator-policy.ts";
import type { SweepNotify } from "./worktree-leftover-sweep.ts";

/**
 * The background job sweep at session start (README "Long commands while a
 * child can ask"; ADR 0007 item 8): once a top-level session has started,
 * find the jobs of the project whose session's process is gone, stop the
 * ones proven still running, and prune the project's old job logs
 * (`src/runtime/background-job-sweep.ts`). A child session never sweeps.
 * The sweep runs after the session start's event loop turn, off the startup
 * path, and reads one folder when the project has no records. Its outcome
 * reaches the user through `notify`.
 */

/** The sweep module loads only here, so the startup import graph does not grow. */
async function runLeftoverJobSweep(cwd: string, notify: SweepNotify): Promise<void> {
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

export function scheduleLeftoverJobSweep(ctx: ExtensionContext, notify: SweepNotify): void {
	if (isSubagentChildEnvironment()) return;
	const { cwd } = ctx;

	setTimeout(() => {
		void runLeftoverJobSweep(cwd, notify);
	}, 0);
}
