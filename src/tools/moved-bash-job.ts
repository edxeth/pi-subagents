import type { AgentToolResult, BashToolDetails, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { type AdoptedJob, type AdoptedOutcome, prepareAdoptedJob } from "../runtime/adopted-jobs.ts";
import { jobRecordsDir } from "../runtime/background-job-records.ts";
import type { BackgroundJob } from "../runtime/background-jobs.ts";
import type { MovedCall, MoveRequest } from "../runtime/foreground-bash-calls.ts";
import { jobLogFileName, jobLogFolderForJobs, startInJobLogFolder } from "../runtime/job-log-folders.ts";
import { readJsonString } from "../session/session-json.ts";
import { jobExitReporter } from "./background-exit-report.ts";
import { movedCallText } from "./moved-call-text.ts";

const MS_PER_SECOND = 1000;

type Partial = AgentToolResult<BashToolDetails | undefined>;

interface MoveFacts {
	pi: Pick<ExtensionAPI, "sendMessage">;
	request: MoveRequest;
	callId: string;
	command: string;
	startedAt: number;
	timeoutSeconds: number | undefined;
	output: string;
	latestDetails: BashToolDetails | undefined;
	cwd: string;
	sessionId: string;
	execCommand: boolean;
	nested: boolean;
	otherCalls: string[];
	abort: () => void;
	takeOver: (job: MovedJob) => void;
}

export interface MovedJob {
	show: (partial: Partial) => void;
	settle: (end: { result: Partial } | { error: Error }) => void;
}

type CommittedMove = { moved: false; reason: string } | { moved: true; outcome: MovedCall; text: string };

const reporters = new WeakMap<object, (job: BackgroundJob) => void>();

function reporterFor(pi: MoveFacts["pi"]) {
	let report = reporters.get(pi);

	if (!report) {
		report = jobExitReporter(pi).report;
		reporters.set(pi, report);
	}

	return report;
}

function partialText(partial: Partial | undefined) {
	return (partial?.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function savedOutputPathOf(details: BashToolDetails | undefined) {
	return readJsonString(details?.fullOutputPath);
}

// WARNING: Pi's bash rejects with its output, its saved-output line and its status line: the path comes from Pi's typed details, kept only when Pi's last line before the status names it, and the timeout only from this call's own limit.
function outcomeOfError(message: string, savedPath: string | undefined, timeoutSeconds: number | undefined) {
	const status = message.split("\n").at(-1) ?? "";
	const outcome: AdoptedOutcome = { error: status };

	if (savedPath !== undefined && message.endsWith(`Full output: ${savedPath}]\n\n${status}`)) {
		outcome.fullOutputPath = savedPath;
	}

	const timedOut = timeoutSeconds === undefined ? undefined : `Command timed out after ${timeoutSeconds} seconds`;

	if (timedOut !== undefined && (status === timedOut || status.startsWith(`${timedOut}. `))) outcome.timedOut = true;
	else outcome.failedWhileRunning = true;

	return outcome;
}

function exitCodeOf(structured: Partial["structuredContent"]) {
	if (!(structured instanceof Object) || !("exit_code" in structured)) return undefined;
	const code = structured.exit_code;

	return Number.isFinite(code) ? Number(code) : undefined;
}

function outcomeOfResult(result: Partial) {
	const exitCode = exitCodeOf(result.structuredContent);

	const outcome: AdoptedOutcome =
		exitCode === undefined ? { error: "Pi's bash returned no exit code", failedWhileRunning: true } : { exitCode };

	const savedPath = savedOutputPathOf(result.details);

	if (savedPath !== undefined) outcome.fullOutputPath = savedPath;

	return outcome;
}

function movedJob(adopted: AdoptedJob, facts: MoveFacts) {
	let savedPath = savedOutputPathOf(facts.latestDetails);

	const noteSavedPath = (partial: Partial) => {
		savedPath = savedOutputPathOf(partial.details) ?? savedPath;
	};

	const show = (text: string) => {
		try {
			adopted.showOutput(text);
		} catch (error) {
			adopted.job.logError ??= error instanceof Error ? error.message : String(error);
		}
	};

	return {
		show: (partial) => {
			noteSavedPath(partial);
			show(partialText(partial));
		},
		settle: (end) => {
			if ("result" in end) {
				show(partialText(end.result));
				adopted.settle(outcomeOfResult(end.result));

				return;
			}

			const message = end.error.message;

			show(message);
			adopted.settle(outcomeOfError(message, savedPath, facts.timeoutSeconds));
		},
	} satisfies MovedJob;
}

// WARNING: after the admission the job owns the command, so the call must end even when its text fails.
function safeText(build: () => string) {
	try {
		return build();
	} catch (error) {
		return `bash: this command was moved to the background, but its description failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

// WARNING: the commit order of ADR 0011: prepare the log and its holder, seed the output, admit the job, the call handing the command over (takeOver) before any job listener runs; any failure before the admission removes what was made and leaves the call in the foreground.
function commitMove(facts: MoveFacts) {
	const recordsDir = jobRecordsDir(facts.cwd);
	const report = reporterFor(facts.pi);
	let prepared: ReturnType<typeof prepareAdoptedJob>;

	try {
		prepared = startInJobLogFolder(
			jobLogFolderForJobs(facts.sessionId, recordsDir),
			facts.sessionId,
			recordsDir,
			(folder) =>
				prepareAdoptedJob({
					command: facts.command,
					cwd: facts.cwd,
					startedAt: facts.startedAt,
					logPathFor: (id) => join(folder, jobLogFileName(id)),
					timeLimitMs: facts.timeoutSeconds === undefined ? undefined : facts.timeoutSeconds * MS_PER_SECOND,
					abort: facts.abort,
					onEnd: report,
				}),
		);
	} catch (error) {
		return {
			moved: false,
			reason: `its job log could not be made: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies CommittedMove;
	}

	let adopted: AdoptedJob;

	try {
		prepared.seed(facts.output);
		adopted = prepared.admit((admitted) => facts.takeOver(movedJob(admitted, facts)));
	} catch (error) {
		prepared.discard();

		return {
			moved: false,
			reason: `the job could not be admitted: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies CommittedMove;
	}

	const { job } = adopted;
	const ranMs = Math.max(0, Date.now() - facts.startedAt);

	const outcome: MovedCall = {
		moved: true,
		callId: facts.callId,
		jobId: job.id,
		command: facts.command,
		ranMs,
		logPath: job.logPath,
		nested: facts.nested,
		otherCalls: facts.otherCalls,
		stoppable: facts.execCommand,
	};

	const text = safeText(() =>
		movedCallText({
			actor: facts.request.actor,
			ranMs,
			jobId: job.id,
			logPath: job.logPath,
			note: facts.request.note,
			output: facts.output,
			execCommand: facts.execCommand,
			timeoutSeconds: facts.timeoutSeconds,
		}),
	);

	return { moved: true, outcome, text } satisfies CommittedMove;
}

export default { commitMove, partialText };
