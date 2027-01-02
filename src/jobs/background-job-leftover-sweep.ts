import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "../launch-contract/child-launch-env.ts";
import { traceSubagentLaunch } from "../trace.ts";

// WARNING: the owner's rule: the cleanup of old jobs never shows anything to the user, so its result and its failure go to the trace log only.
async function runLeftoverJobSweep(cwd: string) {
	try {
		const { sweepLeftoverJobs } = await import("./background-job-sweep.ts");

		traceSubagentLaunch("background-job.sweep", await sweepLeftoverJobs({ cwd }));
	} catch (error) {
		traceSubagentLaunch("background-job.sweep-failed", {
			cwd,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

export function scheduleLeftoverJobSweep(ctx: Pick<ExtensionContext, "cwd">) {
	if (isSubagentChildEnvironment()) return;
	const { cwd } = ctx;

	setTimeout(() => {
		void runLeftoverJobSweep(cwd);
	}, 0);
}
