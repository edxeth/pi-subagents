import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatBinaryBytes, LOG_TAIL_BYTES, readLogTail, type LogTail } from "../log/background-job-log.ts";
import { pruneAllJobLogs } from "../log/background-job-log-retention.ts";
import type { BackgroundJob, OperatorCleanup } from "../background-jobs.ts";
import { GONE_LOG_REASON } from "../log/job-log-folders.ts";
import { parentMessageSink } from "../../messaging/parent-delivery.ts";
import { cleanupDetails, type ExitMessageDetails, exitDisplay } from "./background-command-display.ts";
import { EXIT_MESSAGE_TYPE } from "./exit-message-type.ts";
import {
	cleanupText,
	DEFAULT_TAIL_LINES,
	leftoversText,
	logCutText,
	named,
	operatorText,
	stateText,
} from "./job-wording.ts";
import { terminalShownLine } from "../log/terminal-log-text.ts";

function cutText(job: BackgroundJob) {
	const cut = logCutText(job);

	return cut === undefined ? "" : ` (${cut})`;
}

export function shownLogTail(logPath: string, lines: number) {
	const tail: LogTail = readLogTail(logPath, lines);

	return { ...tail, lines: tail.lines.map(terminalShownLine) } satisfies LogTail;
}

export function logExcerpt(job: BackgroundJob, tail: LogTail, pathWhenMore: boolean) {
	if (tail.gone) return `Its log ${job.logPath} is gone: ${GONE_LOG_REASON}.`;

	if (tail.lines.length === 0 && tail.more) {
		const where = pathWhenMore ? job.logPath : "the log";

		return `No complete line in the last ${formatBinaryBytes(LOG_TAIL_BYTES)} of ${where}${cutText(job)}.`;
	}

	if (tail.lines.length === 0) return `The log is empty${cutText(job)}.`;
	const count = `${tail.lines.length} ${tail.lines.length === 1 ? "line" : "lines"}`;

	const head = !tail.more
		? `Whole log${cutText(job)}`
		: pathWhenMore
			? `Last ${count} of ${job.logPath}${cutText(job)}`
			: `Last ${count} of the log${cutText(job)}`;

	return `${head}:\n${tail.lines.join("\n")}`;
}

function pruneAtJobEnd(job: BackgroundJob) {
	try {
		pruneAllJobLogs([job.logPath]);

		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function savedOutputText(job: BackgroundJob) {
	const saved = job.fullOutputPath === undefined ? "" : ` Pi saved the whole output to ${job.fullOutputPath}.`;
	const logError = job.logError === undefined ? "" : ` The job's log could not be written: ${job.logError}.`;

	return `${saved}${logError}`;
}

// WARNING: the exit report goes out whatever happens to the log: a log that cannot be read is said so, never shown as empty.
function readExitTail(logPath: string) {
	try {
		return { tail: shownLogTail(logPath, DEFAULT_TAIL_LINES), readError: undefined };
	} catch (error) {
		return {
			tail: { lines: [], more: false } satisfies LogTail,
			readError: error instanceof Error ? error.message : String(error),
		};
	}
}

export function exitWakesAgent(job: BackgroundJob) {
	return job.operatorStop?.wake ?? job.agentStop !== "seen-stopped";
}

export function jobExitReporter(pi: Pick<ExtensionAPI, "sendMessage">) {
	const sink = parentMessageSink(pi);

	function report(job: BackgroundJob) {
		if (job.stoppedBySessionEnd) return;

		const pruneError = pruneAtJobEnd(job);
		const prune = pruneError === undefined ? "" : ` The prune of old job logs failed: ${pruneError}.`;
		const { tail, readError } = readExitTail(job.logPath);

		const excerpt =
			readError === undefined ? logExcerpt(job, tail, true) : `Its log ${job.logPath} could not be read: ${readError}.`;

		const text =
			`Background job ${named(job)} ${stateText(job)}: ${job.command}.` +
			`${leftoversText(job)}${operatorText(job)}${savedOutputText(job)}${prune} ${excerpt}`;

		const details: ExitMessageDetails = { id: job.id, state: job.state, exitCode: job.exitCode, logPath: job.logPath };

		if (job.logCuts > 0) details.logCuts = job.logCuts;

		if (job.leftovers !== undefined) details.leftovers = job.leftovers;
		details.display = exitDisplay(job, { tail, pruneError, readError });
		sink.sendMessage(
			{ customType: EXIT_MESSAGE_TYPE, content: text, display: true, details },
			{ deliverAs: "steer", triggerTurn: exitWakesAgent(job) },
		);
	}

	function reportCleanup(job: BackgroundJob, cleanup: OperatorCleanup) {
		if (job.stoppedBySessionEnd) return;

		const details: ExitMessageDetails = cleanupDetails(job, cleanup);

		sink.sendMessage(
			{ customType: EXIT_MESSAGE_TYPE, content: cleanupText(job, cleanup), display: true, details },
			{ deliverAs: "steer", triggerTurn: exitWakesAgent(job) },
		);
	}

	return { report, reportCleanup };
}
