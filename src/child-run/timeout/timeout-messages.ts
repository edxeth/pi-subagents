import { formatElapsed } from "../../text/elapsed-format.ts";
import type { SubagentResult, SubagentTimeoutKind } from "../../types.ts";

export function formatTimeoutSeconds(seconds: number) {
	if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600}h`;

	if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m`;

	return `${seconds}s`;
}

export function getUnconfirmedStopDetails(result: Pick<SubagentResult, "timeoutKillFailed">) {
	const details: Pick<SubagentResult, "timeoutKillFailed"> = result.timeoutKillFailed
		? { timeoutKillFailed: true }
		: {};

	return details;
}

export function getTimeoutResultDetails(
	result: Pick<SubagentResult, "timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed">,
) {
	const details: Pick<SubagentResult, "timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed"> =
		getUnconfirmedStopDetails(result);

	if (!result.timedOut) return details;
	details.timedOut = result.timedOut;

	if (result.timedOutAfter !== undefined) details.timedOutAfter = result.timedOutAfter;

	if (result.timeoutBlocksResume) details.timeoutBlocksResume = true;

	return details;
}

export function formatUnconfirmedStopWarning(result: Pick<SubagentResult, "timedOut" | "timeoutKillFailed">) {
	if (!result.timeoutKillFailed || result.timedOut) return "";

	return (
		"\n\nWarning: the system could not confirm that this sub-agent's processes stopped. " +
		"Some can still be running. Check them and stop them before you trust this result."
	);
}

export function formatUnconfirmedResumeCaution(result: Pick<SubagentResult, "timeoutKillFailed">) {
	return result.timeoutKillFailed
		? " Resume this session only after you have confirmed those old processes stopped."
		: "";
}

export function formatTimeoutWrapUpOutcome(
	result: Pick<SubagentResult, "name" | "elapsed" | "summary"> & {
		timeoutWrapUp: NonNullable<SubagentResult["timeoutWrapUp"]>;
	},
) {
	const limit = result.timeoutWrapUp.kind === "timeout" ? "whole-run limit" : "no-output limit";

	return (
		`Sub-agent "${result.name}" completed its time-limit wrap-up (${formatElapsed(result.elapsed)}). ` +
		`The parent interrupted its active operation at ${result.timeoutWrapUp.threshold}% of its ${limit} ` +
		`so the remaining time was reserved for this report. A short or partial report is expected; check what remains unfinished.\n\n` +
		result.summary
	);
}

export interface TimeoutNoticeInput {
	name: string;
	summary: string;
	elapsed: number;
	timedOut: SubagentTimeoutKind;
	timedOutAfter?: number;
	timeoutBlocksResume?: boolean;
	timeoutKillFailed?: boolean;
}

export function formatTimeoutOutcome(result: TimeoutNoticeInput, hasOutput: boolean) {
	const budget = result.timedOutAfter !== undefined ? formatTimeoutSeconds(result.timedOutAfter) : "its";

	const headline =
		result.timedOut === "idle-timeout"
			? `Sub-agent "${result.name}" stopped producing output, so the system stopped it ` +
				`after ${formatElapsed(result.elapsed)}. Its agent file sets a limit of ${budget} without output; messages you sent it do not count as its output.`
			: `Sub-agent "${result.name}" ran out of time, so the system stopped it ` +
				`after ${formatElapsed(result.elapsed)}. Its agent file sets a limit of ${budget} for the whole run.`;

	const body = hasOutput
		? `Partial work from before it stopped. It is incomplete, so check it before you trust it:\n\n${result.summary}`
		: "It produced no output before it stopped.";

	const guidance = result.timeoutBlocksResume
		? "This agent does not allow a resume after a limit stops it. " +
			"Start a new sub-agent with a smaller task instead."
		: "A sub-agent that used its whole limit once usually does it again. " +
			"A resume gets the same limit, so it can stop at the same point. " +
			"It is usually better to finish the work yourself, or to start a new sub-agent with a smaller task.";

	const killWarning = result.timeoutKillFailed
		? "\n\nWarning: the system could not confirm that this sub-agent stopped. " +
			"Its pane can still be running. Check it and close it before you trust this result."
		: "";

	return `${headline} A limit stop is not a failure.\n\n${body}\n\n${guidance}${killWarning}`;
}

export function formatTimeoutWarning(kind: SubagentTimeoutKind, budgetSeconds: number, spentSeconds: number) {
	const remaining = Math.max(0, budgetSeconds - spentSeconds);

	const clockOrigin =
		"This clock belongs to the current logical sub-agent run. A process restart for wrap-up does not reset it. " +
		"Conversation inherited or forked when the original child was launched consumed zero seconds of it. " +
		"The elapsed and remaining values below are authoritative; do not infer time from the transcript. ";

	if (kind === "idle-timeout") {
		return (
			clockOrigin +
			`Idle limit: you have produced no output for ${spentSeconds}s, and your limit is ${budgetSeconds}s ` +
			`without output. About ${remaining}s remain. ` +
			"Output means a message from you or a completed tool result. Time spent inside one long tool call counts as silence until that result exists. " +
			"At the limit the system stops you, and work you did not report is lost. " +
			"If you wait for something that will not finish, stop waiting. " +
			"Report what you have now, even if it is incomplete."
		);
	}

	return (
		clockOrigin +
		`Time limit: you have been running for ${spentSeconds}s, and your limit is ${budgetSeconds}s ` +
		`for this whole run. About ${remaining}s remain. ` +
		"At the limit the system stops you, and work you did not report is lost. " +
		"Stop taking on new work. Report your result now, even if it is incomplete."
	);
}
