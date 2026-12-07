import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { type AdoptedJob, adoptJob } from "../runtime/adopted-jobs.ts";
import type { BackgroundJob } from "../runtime/background-jobs.ts";

const MS_PER_SECOND = 1000;

function textOf(result: { content?: Array<{ type: string; text?: string }> } | undefined) {
	return (result?.content ?? [])
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

type Outcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

const BashExit = Type.Object({ exit_code: Type.Number() });

function exitCodeOf(outcome: Outcome) {
	const structured = outcome.result.structuredContent;

	if (Value.Check(BashExit, structured)) return structured.exit_code;

	if (!outcome.isError) return 0;
	const line = /(?:^|\n)Command exited with code (\d+)\s*$/.exec(textOf(outcome.result));

	return line ? Number(line[1]) : undefined;
}

async function runAsJob(ctx: ExtensionToolContext, command: string, adopted: AdoptedJob, controller: AbortController) {
	try {
		const outcome = await ctx.executeTool(
			"bash",
			{ command },
			{ signal: controller.signal, onUpdate: (partial) => adopted.showOutput(textOf(partial)) },
		);

		const text = textOf(outcome.result);
		const exitCode = exitCodeOf(outcome);

		adopted.showOutput(text);
		adopted.settle(exitCode === undefined ? { error: text || "the bash call failed" } : { exitCode });
	} catch (error) {
		adopted.settle({ error: error instanceof Error ? error.message : String(error) });
	}
}

export interface ReplacedBashStart {
	title?: string;
	command: string;
	timeoutSeconds?: number;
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
		timeLimitMs: start.timeoutSeconds === undefined ? undefined : start.timeoutSeconds * MS_PER_SECOND,
		abort: () => controller.abort(),
		onEnd: start.onEnd,
	});

	const limit =
		start.timeoutSeconds === undefined
			? undefined
			: setTimeout(() => adopted.stop("timed-out"), start.timeoutSeconds * MS_PER_SECOND);

	limit?.unref();
	void runAsJob(ctx, start.command, adopted, controller).finally(() => clearTimeout(limit));

	return adopted.job;
}
