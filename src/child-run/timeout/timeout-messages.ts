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

type TimeoutResultDetails = Pick<
	SubagentResult,
	"timedOut" | "timedOutAfter" | "timedOutDuring" | "timeoutBlocksResume" | "timeoutKillFailed" | "endedInReportPhase"
>;

export function getTimeoutResultDetails(result: TimeoutResultDetails) {
	const details: TimeoutResultDetails = getUnconfirmedStopDetails(result);

	if (result.endedInReportPhase) details.endedInReportPhase = result.endedInReportPhase;

	if (result.timedOut) details.timedOut = result.timedOut;

	if (result.timedOutAfter !== undefined) details.timedOutAfter = result.timedOutAfter;

	if (result.timedOutDuring) details.timedOutDuring = result.timedOutDuring;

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

const NO_RESUME_AFTER_A_LIMIT =
	"This agent does not allow a resume after a limit ends it. Start a new sub-agent with a smaller task instead.";

export interface ReportPhaseFacts extends Pick<SubagentResult, "name" | "elapsed" | "summary" | "timeoutBlocksResume"> {
	endedInReportPhase: NonNullable<SubagentResult["endedInReportPhase"]>;
}

export function formatReportPhaseOutcome(result: ReportPhaseFacts) {
	const guidance = result.timeoutBlocksResume
		? " This agent does not allow a resume after a limit ends it. If you still need something that is missing, give only that to a new sub-agent."
		: "";

	return (
		`Sub-agent "${result.name}" completed (${formatElapsed(result.elapsed)}), but its time limit ended it. ` +
		`Its agent file sets a limit of ${formatTimeoutSeconds(result.endedInReportPhase.seconds)} for the whole run, ` +
		`and shortly before that its work was stopped so that it could write this report. ` +
		`The report can be short or partial, so check what remains unfinished.${guidance}\n\n` +
		result.summary
	);
}

export function formatReportPhaseFailureNote(
	result: Pick<SubagentResult, "endedInReportPhase" | "timeoutBlocksResume">,
) {
	if (!result.endedInReportPhase) return "";

	return (
		`\n\nIts time limit of ${formatTimeoutSeconds(result.endedInReportPhase.seconds)} was almost used up, ` +
		`so its work had already been stopped for the final report.${result.timeoutBlocksResume ? ` ${NO_RESUME_AFTER_A_LIMIT}` : ""}`
	);
}

export interface TimeoutNoticeInput extends Pick<
	SubagentResult,
	| "name"
	| "summary"
	| "elapsed"
	| "timedOutAfter"
	| "timedOutDuring"
	| "timeoutBlocksResume"
	| "timeoutKillFailed"
	| "worktreeRunEnd"
> {
	timedOut: SubagentTimeoutKind;
}

function limitStopHeadline({ name, elapsed, timedOut, timedOutAfter }: TimeoutNoticeInput) {
	const budget = timedOutAfter !== undefined ? formatTimeoutSeconds(timedOutAfter) : "its time";
	const stopped = `so the system stopped it after ${formatElapsed(elapsed)}`;

	return timedOut === "idle-timeout"
		? `Sub-agent "${name}" gave no sign of life, ${stopped}. Its agent file sets a limit of ${budget} without activity. ` +
				"A sub-agent acts on that limit itself, and this one could not: its process was frozen, its model gave no answer, or something it ran could not be cancelled."
		: `Sub-agent "${name}" ran out of time, ${stopped}. Its agent file sets a limit of ${budget} for the whole run.`;
}

// WARNING: never say that the child produced nothing: it can have changed files without writing text.
function missingTextNote({ worktreeRunEnd }: TimeoutNoticeInput) {
	return worktreeRunEnd?.changesDelivery
		? "It wrote no text before it stopped, but it changed files in its worktree: see the handoff below."
		: "It wrote no text before it stopped. It can still have changed files, so check them before you start over.";
}

function limitStopGuidance({ timedOut, timeoutBlocksResume }: TimeoutNoticeInput) {
	if (timeoutBlocksResume) return NO_RESUME_AFTER_A_LIMIT;

	if (timedOut === "idle-timeout") {
		return (
			"This says little about the task itself. You can resume the sub-agent or start a new one. " +
			"If a command hung, tell the sub-agent to avoid it or to give it a time limit."
		);
	}

	return (
		"A sub-agent that used its whole limit once usually does it again. " +
		"A resume gets the same limit, so it can stop at the same point. " +
		"It is usually better to finish the work yourself, or to start a new sub-agent with a smaller task."
	);
}

export function formatTimeoutOutcome(result: TimeoutNoticeInput, hasOutput: boolean) {
	const canStillRun =
		result.timedOut === "idle-timeout"
			? " The sub-agent may not have stopped what it started, so that can still run now: look for it, and stop it if you do not need it."
			: "";

	const during = result.timedOutDuring
		? ` When it was stopped, this was still running: ${result.timedOutDuring}.${canStillRun}`
		: "";

	const body = hasOutput
		? `Partial work from before it stopped. It is incomplete, so check it before you trust it:\n\n${result.summary}`
		: missingTextNote(result);

	const killWarning = result.timeoutKillFailed
		? "\n\nWarning: the system could not confirm that this sub-agent stopped. " +
			"Its process can still be running. Find it and stop it before you trust this result."
		: "";

	return `${limitStopHeadline(result)}${during} A limit stop is not a failure.\n\n${body}\n\n${limitStopGuidance(result)}${killWarning}`;
}
