import { formatBinaryBytes, LOG_SIZE_LIMIT_BYTES } from "../log/background-job-log.ts";
import { type Leftovers, STOP_ESCALATION_MS } from "../background-job-group.ts";
import type { BackgroundJob, OperatorCleanup } from "../background-jobs.ts";
import { endText, type FailureReason, jobNote, type JobStateFacts, jobState } from "../log/child-jobs-view.ts";
import { formatElapsed } from "../../text/elapsed-format.ts";
import { type Static, Type } from "typebox";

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

export const ExitDisplaySchema = Type.Object({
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

export type LeftoverStop = "signaled" | "unconfirmed" | "gone" | "none";

function stateFacts(job: BackgroundJob) {
	return { ...job, failedAs: job.failedWhileRunning ? "running" : "start" } satisfies JobStateFacts;
}

function jobRow(job: BackgroundJob, now: number, note = jobNote(stateFacts(job), now, "whole")) {
	const row: BackgroundJobRow = { id: job.id, state: jobState(job), command: job.command, note };

	if (job.title !== undefined) row.title = job.title;

	return row;
}

function counted(count: number, noun: string, plural = `${noun}s`) {
	return `${count} ${count === 1 ? noun : plural}`;
}

function pids(members: Array<{ pid: number }>) {
	return `${members.length === 1 ? "pid" : "pids"} ${members.map((member) => member.pid).join(", ")}`;
}

function leftoverWarnings(leftovers: Leftovers | undefined, pgid: number | undefined) {
	if (leftovers === undefined) return [] satisfies DisplayWarning[];

	if (leftovers.kind === "unconfirmed")
		return [
			{ text: `process group ${pgid} still exists; ps could not confirm what it holds` },
		] satisfies DisplayWarning[];
	const count = counted(leftovers.members.length, "process", "processes");

	return [{ text: `${count} still running in its group`, detail: pids(leftovers.members) }] satisfies DisplayWarning[];
}

function cutNotes(job: BackgroundJob) {
	if (job.logCuts === 0) return [];

	return [
		`log cut ${job.logCuts === 1 ? "once" : `${job.logCuts} times`} at ${formatBinaryBytes(LOG_SIZE_LIMIT_BYTES)}`,
	];
}

const ESCALATION = formatElapsed(STOP_ESCALATION_MS / MS_PER_SECOND);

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
			? "stopping what it left running · its command already exited"
			: job.pid === undefined
				? "stopping · its bash call is aborted"
				: `stopping · SIGTERM now, SIGKILL after ${ESCALATION}`;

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
		const count = counted(leftovers.members.length, "process", "processes");
		warnings.push({
			text: `stopping the ${count} it left behind · SIGTERM now, SIGKILL after ${ESCALATION}`,
			detail: pids(leftovers.members),
		});
	} else if (outcome === "unconfirmed") {
		warnings.push({ text: "ps could not confirm what its group still holds · nothing signaled" });
	}

	const note =
		warnings.length === 0
			? `nothing to stop · ${endText(stateFacts(job), "whole")}`
			: jobNote(stateFacts(job), now, "whole");

	return {
		kind: "stop",
		job: jobRow(job, now, note),
		warnings,
		notes: [],
		logPath: job.logPath,
	} satisfies BackgroundDisplay;
}

function exitOutcome(job: BackgroundJob, reason: FailureReason) {
	const after = `after ${formatElapsed(((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND)}`;

	switch (job.state) {
		case "stopped":
			return job.operatorStop === undefined ? `stopped ${after}` : `stopped by you ${after}`;
		case "timed-out":
			return job.timeLimitMs === undefined
				? `timed out ${after}`
				: `timed out after its ${formatElapsed(job.timeLimitMs / MS_PER_SECOND)} limit`;
		case "failed":
			if (job.failedWhileRunning) return reason === "none" ? `failed ${after}` : `failed ${after}: ${job.error}`;

			return reason === "none" ? "failed to start" : `failed to start: ${job.error ?? "unknown error"}`;
		case "running":
			return "running";
		default:
			return job.exitCode === null || job.exitCode === undefined
				? `ended by ${job.signal ?? "a signal"} ${after}`
				: `exited ${job.exitCode} ${after}`;
	}
}

// WARNING: README (/jobs overlay): the chat's second box for an operator's cleanup heads with what really happened (only a signal reads "stopped by you") and draws neither the command nor the log, which the first box shows.
function cleanupDisplay(job: BackgroundJob, cleanup: OperatorCleanup) {
	const what = `${counted(cleanup.pids.length, "process", "processes")} it left running`;
	const pidText = `${cleanup.pids.length === 1 ? "pid" : "pids"} ${cleanup.pids.join(", ")}`;

	const display: ExitDisplay = {
		command: job.command,
		ok: false,
		outcome: `stopped by you: ${what}`,
		elapsedSeconds: Math.max(0, ((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND),
		logLines: 0,
		warnings: [{ text: `SIGTERM sent, SIGKILL after ${ESCALATION}`, detail: pidText }],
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
	} satisfies { id: string; state: string; exitCode: number | null | undefined; logPath: string; display: ExitDisplay };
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
		elapsedSeconds: Math.max(0, ((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND),
		logLines: end.tail.lines.length,
		logMore: end.tail.more,
		warnings,
		notes: cutNotes(job),
	};

	if (job.title !== undefined) display.title = job.title;

	return display;
}
