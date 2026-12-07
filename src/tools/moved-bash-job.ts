import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { type AdoptedJob, type AdoptedOutcome, prepareAdoptedJob } from "../runtime/adopted-jobs.ts";
import { jobRecordsDir } from "../runtime/background-job-records.ts";
import type { BackgroundJob } from "../runtime/background-jobs.ts";
import type { MovedCall, MoveRequest } from "../runtime/foreground-bash-calls.ts";
import { jobLogFileName, jobLogFolderForJobs, startInJobLogFolder } from "../runtime/job-log-folders.ts";
import { jobExitReporter } from "./background-exit-report.ts";
import { movedCallText } from "./moved-call-text.ts";

const MS_PER_SECOND = 1000;

type Partial = AgentToolResult<unknown>;

interface MoveFacts {
	pi: Pick<ExtensionAPI, "sendMessage">;
	request: MoveRequest;
	callId: string;
	command: string;
	startedAt: number;
	timeoutSeconds: number | undefined;
	output: string;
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

const BashExit = Type.Object({ exit_code: Type.Number() });

const SavedOutput = Type.Object({ fullOutputPath: Type.String() });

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

// WARNING: Pi's bash rejects with its output and a status line; only its own status texts are read, never the command's output.
function outcomeOfError(message: string) {
	const status = message.split("\n").at(-1) ?? "";

	const fullOutputPath = /\bFull output: (\S+)\]$/m.exec(message)?.[1];
	const outcome: AdoptedOutcome = { error: status };

	if (fullOutputPath !== undefined) outcome.fullOutputPath = fullOutputPath;

	if (/^Command timed out after \d+ seconds/.test(status)) outcome.timedOut = true;
	else if (status !== "Command aborted") outcome.failedWhileRunning = true;

	return outcome;
}

function outcomeOfResult(result: Partial) {
	const structured = result.structuredContent;

	const outcome: AdoptedOutcome = Value.Check(BashExit, structured)
		? { exitCode: structured.exit_code }
		: { error: "Pi's bash returned no exit code", failedWhileRunning: true };

	if (Value.Check(SavedOutput, result.details)) outcome.fullOutputPath = result.details.fullOutputPath;

	return outcome;
}

function movedJob(adopted: AdoptedJob) {
	const show = (text: string) => {
		try {
			adopted.showOutput(text);
		} catch (error) {
			adopted.job.logError ??= error instanceof Error ? error.message : String(error);
		}
	};

	return {
		show: (partial) => show(partialText(partial)),
		settle: (end) => {
			if ("result" in end) {
				show(partialText(end.result));
				adopted.settle(outcomeOfResult(end.result));

				return;
			}

			const message = end.error.message;

			show(message);
			adopted.settle(outcomeOfError(message));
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
		adopted = prepared.admit((admitted) => facts.takeOver(movedJob(admitted)));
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
