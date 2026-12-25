import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { type AdoptedJob, adoptJob } from "../adopted-jobs.ts";
import type { BackgroundJob } from "../background-jobs.ts";
import { BASH_TOOL_NAME, outcomeOfCall, resultText } from "./pi-bash-result.ts";

async function runAsJob(ctx: ExtensionToolContext, command: string, adopted: AdoptedJob, controller: AbortController) {
	try {
		const outcome = await ctx.executeTool(
			BASH_TOOL_NAME,
			{ command },
			{ signal: controller.signal, onUpdate: (partial) => adopted.showOutput(resultText(partial)) },
		);

		adopted.showOutput(resultText(outcome.result));
		adopted.settle(outcomeOfCall(outcome));
	} catch (error) {
		adopted.settle({ error: error instanceof Error ? error.message : String(error) });
	}
}

export interface ReplacedBashStart {
	title?: string;
	command: string;
	timeLimitMs?: number;
	logPathFor: (id: string) => string;
	onEnd: (job: BackgroundJob) => void;
}

export function startThroughReplacedBash(ctx: ExtensionToolContext, start: ReplacedBashStart) {
	const controller = new AbortController();

	const adopted = adoptJob({
		title: start.title,
		command: start.command,
		cwd: ctx.cwd,
		logPathFor: start.logPathFor,
		timeLimitMs: start.timeLimitMs,
		abort: () => controller.abort(),
		onEnd: start.onEnd,
	});

	const limit =
		start.timeLimitMs === undefined ? undefined : setTimeout(() => adopted.stop("timed-out"), start.timeLimitMs);

	limit?.unref();
	void runAsJob(ctx, start.command, adopted, controller).finally(() => clearTimeout(limit));

	return adopted.job;
}
