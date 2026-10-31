import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { type AdoptedJob, adoptJob } from "../runtime/adopted-jobs.ts";
import type { BackgroundJob } from "../runtime/background-jobs.ts";

/**
 * A background start in a session whose bash belongs to another extension (ADR 0008): the command runs as that bash
 * call, through `ctx.executeTool` (the session's tool_call handlers apply), and is left running as an adopted
 * job (`adopted-jobs.ts`). A block or a fast failure shows in the job's end message, which follows the start.
 */

const MS_PER_SECOND = 1000;

/** A tool result's text blocks. */
function textOf(result: { content?: Array<{ type: string; text?: string }> } | undefined): string {
	return (result?.content ?? [])
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

type Outcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

/** The structured result a bash that keeps Pi's output schema returns. */
const BashExit = Type.Object({ exit_code: Type.Number() });

/**
 * The exit code a bash result reports: its structured exit_code; else 0 for a success; else the code of the closing
 * "Command exited with code N" line Pi's bash ends a failure with, a line of its own. The command's output or a block
 * reason may quote the phrase.
 */
function exitCodeOf(outcome: Outcome): number | undefined {
	const structured = outcome.result.structuredContent;

	if (Value.Check(BashExit, structured)) return structured.exit_code;

	if (!outcome.isError) return 0;
	const line = /(?:^|\n)Command exited with code (\d+)\s*$/.exec(textOf(outcome.result));

	return line ? Number(line[1]) : undefined;
}

/** Runs the command as the session's bash call and settles the job with the call's end. */
async function runAsJob(
	ctx: ExtensionToolContext,
	command: string,
	adopted: AdoptedJob,
	controller: AbortController,
): Promise<void> {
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
		// executeTool reports a tool's failure as an error result; a rejection is Pi's own failure: the job ends with it.
		adopted.settle({ error: error instanceof Error ? error.message : String(error) });
	}
}

export interface ReplacedBashStart {
	command: string;
	timeoutSeconds?: number;
	logPathFor: (id: string) => string;
	onEnd: (job: BackgroundJob) => void;
}

export function startThroughReplacedBash(ctx: ExtensionToolContext, start: ReplacedBashStart): BackgroundJob {
	const controller = new AbortController();

	const adopted = adoptJob({
		command: start.command,
		cwd: ctx.cwd,
		logPathFor: start.logPathFor,
		abort: () => controller.abort(),
		onEnd: start.onEnd,
	});

	const limit =
		start.timeoutSeconds === undefined
			? undefined
			: setTimeout(() => adopted.stop("timed-out"), start.timeoutSeconds * MS_PER_SECOND);

	limit?.unref();
	// Not awaited: the job outlives this call. The call's own abort signal is not passed: Escape leaves a job running.
	void runAsJob(ctx, start.command, adopted, controller).finally(() => clearTimeout(limit));

	return adopted.job;
}
