import type { Leftovers } from "../background-job-group.ts";
import type { BackgroundJob, JobState, OperatorCleanup } from "../background-jobs.ts";
import {
	endText,
	type FailureReason,
	jobNote,
	type JobStateFacts,
	jobState,
	NOTE_CLAUSES,
} from "../log/child-jobs-view.ts";
import { formatElapsed } from "../../text/elapsed-format.ts";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { KILL_AFTER_SHOWN, logCutText, pidList, processCount } from "./job-wording.ts";

const MS_PER_SECOND = 1000;

const StateSchema = Type.Union([
	Type.Literal("running"),
	Type.Literal("ok"),
	Type.Literal("error"),
	Type.Literal("none"),
]);

const JobRowSchema = Type.Object({
	id: Type.String(),
	title: Type.Optional(Type.String()),
	state: StateSchema,
	command: Type.String(),
	note: Type.String(),
});

const Lines = Type.Array(Type.String());

const WarningSchema = Type.Object({ text: Type.String(), detail: Type.Optional(Type.String()) });

const Warnings = Type.Array(WarningSchema);

export type DisplayWarning = Static<typeof WarningSchema>;

export const BackgroundDisplaySchema = Type.Union([
	Type.Object({
		kind: Type.Literal("start"),
		job: JobRowSchema,
		pid: Type.Optional(Type.Number()),
		warnings: Warnings,
		logPath: Type.String(),
	}),
	Type.Object({
		kind: Type.Literal("job"),
		job: JobRowSchema,
		warnings: Warnings,
		logLines: Type.Number(),
		logMore: Type.Optional(Type.Boolean()),
		notes: Lines,
		logPath: Type.String(),
	}),
	Type.Object({ kind: Type.Literal("list"), jobs: Type.Array(JobRowSchema) }),
	Type.Object({
		kind: Type.Literal("stop"),
		job: JobRowSchema,
		warnings: Warnings,
		notes: Lines,
		logPath: Type.String(),
	}),
]);

export type BackgroundJobRow = Static<typeof JobRowSchema>;

export type BackgroundDisplay = Static<typeof BackgroundDisplaySchema>;

const ExitDisplaySchema = Type.Object({
	title: Type.Optional(Type.String()),
	command: Type.String(),
	ok: Type.Boolean(),
	outcome: Type.String(),
	elapsedSeconds: Type.Number(),
	logLines: Type.Number(),
	logMore: Type.Optional(Type.Boolean()),
	warnings: Warnings,
	notes: Lines,
	// WARNING: the box for an operator's cleanup of what a job left running: its outcome is the headline, with no command row and no log section.
	cleanup: Type.Optional(Type.Boolean()),
});

export type ExitDisplay = Static<typeof ExitDisplaySchema>;

export interface ExitMessageDetails {
	id: string;
	state: JobState;
	exitCode: number | null | undefined;
	logPath: string;
	logCuts?: number;
	leftovers?: Leftovers;
	display?: ExitDisplay;
}

const ExitId = Type.Object({ id: Type.String() });

const ExitState = Type.Object({ state: Type.String() });

const ExitCode = Type.Object({ exitCode: Type.Union([Type.Number(), Type.Null()]) });

const ExitLogPath = Type.Object({ logPath: Type.String() });

const ExitView = Type.Object({ display: ExitDisplaySchema });

// WARNING: a session file keeps the messages of every earlier version: each field is read on its own, so one that does not fit costs only itself.
export function readExitDetails({ details }: { details?: unknown }) {
	return {
		id: Value.Check(ExitId, details) ? details.id : undefined,
		state: Value.Check(ExitState, details) ? details.state : undefined,
		exitCode: Value.Check(ExitCode, details) ? details.exitCode : undefined,
		logPath: Value.Check(ExitLogPath, details) ? details.logPath : undefined,
		display: Value.Check(ExitView, details) ? details.display : undefined,
	};
}

export type ExitFacts = ReturnType<typeof readExitDetails>;

export type LeftoverStop = "signaled" | "unconfirmed" | "gone" | "none";

function stateFacts(job: BackgroundJob) {
	return { ...job, failedAs: job.failedWhileRunning ? "running" : "start" } satisfies JobStateFacts;
}

function jobRow(job: BackgroundJob, now: number, note = jobNote(stateFacts(job), now, "whole")) {
	const row: BackgroundJobRow = { id: job.id, state: jobState(job), command: job.command, note };

	if (job.title !== undefined) row.title = job.title;

	return row;
}

function pidsOf(members: Array<{ pid: number }>) {
	return pidList(members.map((member) => member.pid));
}

function leftoverWarnings(leftovers: Leftovers | undefined, pgid: number | undefined) {
	if (leftovers === undefined) return [] satisfies DisplayWarning[];

	if (leftovers.kind === "unconfirmed")
		return [
			{ text: `process group ${pgid} still exists; ps could not confirm what it holds` },
		] satisfies DisplayWarning[];

	return [
		{
			text: `${processCount(leftovers.members.length)} still running in its group`,
			detail: pidsOf(leftovers.members),
		},
	] satisfies DisplayWarning[];
}

function cutNotes(job: BackgroundJob) {
	const cut = logCutText(job);

	return cut === undefined ? [] : [`log ${cut}`];
}

export function startDisplay(job: BackgroundJob, now: number) {
	const warnings: DisplayWarning[] =
		job.recordError === undefined
			? []
			: [{ text: "a crash of this session would not find the job", detail: job.recordError }];

	return {
		kind: "start",
		job: jobRow(job, now),
		pid: job.pid,
		warnings,
		logPath: job.logPath,
	} satisfies BackgroundDisplay;
}

function failureReason(job: BackgroundJob, tail: { lines: string[] }) {
	const error = job.error?.trim() ?? "";
	const inLog = error !== "" && tail.lines.join("\n").trimEnd().endsWith(error);

	return (inLog ? "none" : "whole") satisfies FailureReason;
}

export function statusDisplay(job: BackgroundJob, tail: { lines: string[]; more: boolean }, now: number) {
	return {
		kind: "job",
		job: jobRow(job, now, jobNote(stateFacts(job), now, failureReason(job, tail))),
		warnings: leftoverWarnings(job.leftovers, job.pid),
		logLines: tail.lines.length,
		logMore: tail.more,
		notes: cutNotes(job),
		logPath: job.logPath,
	} satisfies BackgroundDisplay;
}

export function listDisplay(jobs: BackgroundJob[], now: number) {
	return { kind: "list", jobs: jobs.map((job) => jobRow(job, now)) } satisfies BackgroundDisplay;
}

export function stoppingDisplay(job: BackgroundJob, now: number) {
	const how =
		job.exitCode !== undefined
			? `stopping what it left running${NOTE_CLAUSES}its command already exited`
			: job.pid === undefined
				? `stopping${NOTE_CLAUSES}its bash call is aborted`
				: `stopping${NOTE_CLAUSES}SIGTERM now, ${KILL_AFTER_SHOWN}`;

	return {
		kind: "stop",
		job: jobRow(job, now, how),
		warnings: [],
		notes: [],
		logPath: job.logPath,
	} satisfies BackgroundDisplay;
}

export function endedStopDisplay(
	job: BackgroundJob,
	leftovers: Leftovers | undefined,
	outcome: LeftoverStop,
	now: number,
) {
	const warnings: DisplayWarning[] = [];

	if (outcome === "signaled" && leftovers?.kind === "processes") {
		warnings.push({
			text: `stopping the ${processCount(leftovers.members.length)} it left behind · SIGTERM now, ${KILL_AFTER_SHOWN}`,
			detail: pidsOf(leftovers.members),
		});
	} else if (outcome === "unconfirmed") {
		warnings.push({ text: "ps could not confirm what its group still holds · nothing signaled" });
	}

	const note =
		warnings.length === 0
			? `nothing to stop${NOTE_CLAUSES}${endText(stateFacts(job), "whole")}`
			: jobNote(stateFacts(job), now, "whole");

	return {
		kind: "stop",
		job: jobRow(job, now, note),
		warnings,
		notes: [],
		logPath: job.logPath,
	} satisfies BackgroundDisplay;
}

function ranSeconds(job: BackgroundJob) {
	return ((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND;
}

function exitOutcome(job: BackgroundJob, reason: FailureReason) {
	if (job.state === "stopped" && job.operatorStop !== undefined) {
		return `stopped by you after ${formatElapsed(ranSeconds(job))}`;
	}

	if (job.state === "timed-out" && job.timeLimitMs !== undefined) {
		return `timed out after its ${formatElapsed(job.timeLimitMs / MS_PER_SECOND)} limit`;
	}

	const ended = endText(stateFacts(job), "none");

	return job.state === "failed" && reason !== "none" ? `${ended}: ${job.error ?? "unknown error"}` : ended;
}

// WARNING: README (/jobs overlay): the chat's second box for an operator's cleanup heads with what really happened (only a signal reads "stopped by you") and draws neither the command nor the log, which the first box shows.
function cleanupDisplay(job: BackgroundJob, cleanup: OperatorCleanup) {
	const what = `${processCount(cleanup.pids.length)} it left running`;
	const pidText = pidList(cleanup.pids);

	const display: ExitDisplay = {
		command: job.command,
		ok: false,
		outcome: `stopped by you: ${what}`,
		elapsedSeconds: Math.max(0, ranSeconds(job)),
		logLines: 0,
		warnings: [{ text: `SIGTERM sent, ${KILL_AFTER_SHOWN}`, detail: pidText }],
		notes: [],
		cleanup: true,
	};

	if (cleanup.outcome === "unconfirmed") {
		display.outcome = `not stopped: ${what}`;
		display.warnings = [{ text: "ps could not confirm what its group holds · nothing signaled", detail: pidText }];
	} else if (cleanup.outcome !== "signaled") {
		display.outcome = `nothing to stop: ${what} had already ended`;
		display.warnings = [];
		display.notes = [pidText];
	}

	if (job.title !== undefined) display.title = job.title;

	return display;
}

export function cleanupDetails(job: BackgroundJob, cleanup: OperatorCleanup) {
	return {
		id: job.id,
		state: cleanup.outcome === "signaled" ? "stopped" : job.state,
		exitCode: job.exitCode,
		logPath: job.logPath,
		display: cleanupDisplay(job, cleanup),
	} satisfies ExitMessageDetails;
}

const LOG_UNREAD_WARNING = "its log could not be read";

const LOG_GONE_WARNING = "its log is gone";

const LOG_UNWRITTEN_WARNING = "its log could not be written";

const LOG_UNKNOWN_WARNINGS: ReadonlySet<string> = new Set([
	LOG_UNREAD_WARNING,
	LOG_GONE_WARNING,
	LOG_UNWRITTEN_WARNING,
]);

// WARNING: an exit box with one of these warnings does not know what the command printed: it shows the warning, never "no output" (review F8).
export function logIsUnknown(warnings: readonly { text: string }[]) {
	return warnings.some((warning) => LOG_UNKNOWN_WARNINGS.has(warning.text));
}

export function exitDisplay(
	job: BackgroundJob,
	end: { tail: { lines: string[]; more: boolean; gone?: true }; pruneError: string | undefined; readError?: string },
) {
	const warnings = leftoverWarnings(job.leftovers, job.pid);

	if (end.readError !== undefined) warnings.push({ text: LOG_UNREAD_WARNING, detail: end.readError });

	if (end.tail.gone === true) warnings.push({ text: LOG_GONE_WARNING, detail: job.logPath });

	if (job.logError !== undefined) warnings.push({ text: LOG_UNWRITTEN_WARNING, detail: job.logError });

	if (end.pruneError !== undefined) warnings.push({ text: "the prune of old job logs failed", detail: end.pruneError });

	const display: ExitDisplay = {
		command: job.command,
		ok: jobState(job) === "ok",
		outcome: exitOutcome(job, failureReason(job, end.tail)),
		elapsedSeconds: Math.max(0, ranSeconds(job)),
		logLines: end.tail.lines.length,
		logMore: end.tail.more,
		warnings,
		notes: cutNotes(job),
	};

	if (job.title !== undefined) display.title = job.title;

	return display;
}
