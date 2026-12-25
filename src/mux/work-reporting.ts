import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { backgroundWorkCount, outstandingWork } from "../child-run/outstanding-work.ts";
import { runningJobCount, subscribeJobs } from "../jobs/background-jobs.ts";
import { connectWorkReporter, type WorkReporter } from "./herdr-core-work.ts";

export function registerOutstandingWorkReporting(
	pi: ExtensionAPI,
	connect: (ctx: ExtensionContext) => WorkReporter | undefined = connectWorkReporter,
) {
	let reporter: WorkReporter | undefined;
	let unsubscribe: (() => void) | undefined;

	async function publish() {
		await reporter?.publish(outstandingWork.count, backgroundWorkCount(), runningJobCount());
	}

	pi.on("tool_result", publish);
	pi.on("agent_settled", publish);

	return {
		start(ctx: ExtensionContext) {
			reporter ??= connect(ctx);

			if (reporter && !unsubscribe) {
				const unsubscribeWork = outstandingWork.subscribe(() => void publish());
				const unsubscribeJobs = subscribeJobs(() => void publish());

				unsubscribe = () => {
					unsubscribeWork();
					unsubscribeJobs();
				};
			}

			return publish();
		},
		async stop() {
			unsubscribe?.();
			unsubscribe = undefined;
			await reporter?.stop();
			reporter = undefined;
		},
	};
}
