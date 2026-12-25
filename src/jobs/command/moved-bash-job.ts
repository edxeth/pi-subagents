import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type AdoptedJob, prepareAdoptedJob } from "../adopted-jobs.ts";
import type { MovedCall, MoveRequest } from "../../child-state/foreground-bash-calls.ts";
import { jobExitReporter } from "./background-exit-report.ts";
import { movedCallText } from "./moved-call-text.ts";
import {
	type BashDetails,
	type BashResult,
	outcomeOfError,
	outcomeOfResult,
	resultText,
	savedOutputPath,
} from "./pi-bash-result.ts";
import { startInSessionLogFolder } from "./session-job-start.ts";

const MS_PER_SECOND = 1000;

interface MoveFacts {
	pi: Pick<ExtensionAPI, "sendMessage">;
	request: MoveRequest;
	callId: string;
	command: string;
	startedAt: number;
	timeoutSeconds: number | undefined;
	output: string;
	latestDetails: BashDetails;
	cwd: string;
	sessionId: string;
	execCommand: boolean;
	nested: boolean;
	otherCalls: string[];
	abort: () => void;
	takeOver: (job: MovedJob) => void;
}

export interface MovedJob {
	show: (partial: BashResult) => void;
	settle: (end: { result: BashResult } | { error: Error }) => void;
}

type CommittedMove = { moved: false; reason: string } | { moved: true; outcome: MovedCall; text: string };

function movedJob(adopted: AdoptedJob, facts: MoveFacts) {
	let savedPath = savedOutputPath(facts.latestDetails);

	const noteSavedPath = (partial: BashResult) => {
		savedPath = savedOutputPath(partial.details) ?? savedPath;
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
			show(resultText(partial));
		},
		settle: (end) => {
			if ("result" in end) {
				show(resultText(end.result));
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
export function commitMove(facts: MoveFacts) {
	let prepared: ReturnType<typeof prepareAdoptedJob>;

	try {
		prepared = startInSessionLogFolder(facts.sessionId, facts.cwd, ({ logPathFor }) =>
			prepareAdoptedJob({
				command: facts.command,
				cwd: facts.cwd,
				startedAt: facts.startedAt,
				logPathFor,
				timeLimitMs: facts.timeoutSeconds === undefined ? undefined : facts.timeoutSeconds * MS_PER_SECOND,
				abort: facts.abort,
				onEnd: jobExitReporter(facts.pi).report,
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
