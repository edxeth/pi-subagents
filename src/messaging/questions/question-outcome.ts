import { childName } from "../../launch/child-launch-env.ts";
import type { AgentSettledEvent, ExtensionAPI, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { STOP_ESCALATION_MS } from "../../jobs/background-job-group.ts";
import { type ForcedExitJobs, SESSION_JOBS } from "../../jobs/background-jobs-session-end.ts";
import {
	endAnswerWait,
	endOpenQuestion,
	forgetOpenQuestion,
	type OpenQuestion,
	openQuestion,
	releaseAnswerWaits,
} from "./open-question.ts";
import { flushChildState } from "../../child-state/child-state-recorder.ts";
import type { JsonObject } from "../../session/session-json.ts";

const FORCED_EXIT_DELAY_MS = 750;

export const JOB_STOP_BACKSTOP_MS = STOP_ESCALATION_MS + 3000;

export interface QuestionOutcomeDeps {
	writeExitSignal: (payload: JsonObject, opts?: { supersede?: boolean }) => "accepted" | "owned" | "no-session";
	requestShutdown: (ctx: { shutdown: () => void }) => void;
	getOutputTokens: () => number;
	jobs?: ForcedExitJobs;
	exit?: (code: number) => void;
}

export interface QuestionOutcome {
	askAndEnd(question: { id: string; body: string }, reason: string, ctx: { shutdown: () => void }): string;
	recordOpenQuestionAtEnd(): boolean;
	endAtReplyDeadline(ctx: { shutdown: () => void }): string;
	endWithoutParent(ctx: { shutdown: () => void }): string;
	suppressForcedExit(): void;
	rearmForcedExit(): void;
}

export interface QuestionOutcomeMode {
	autoExit: boolean;
	isInteractive: boolean;
}

function lastText(message: MessageEndEvent["message"]) {
	if (message.role !== "assistant") return "";

	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
}

declare global {
	var piSubagentsLastReportV1: { text: string } | undefined;
}

export function installQuestionOutcome(pi: ExtensionAPI, deps: QuestionOutcomeDeps, mode: QuestionOutcomeMode) {
	let exitTimer: ReturnType<typeof setTimeout> | undefined;
	let exitSuppressed = mode.isInteractive && !mode.autoExit;
	let outcomeDurable = false;
	let shutDown = false;
	const lastReport = (globalThis.piSubagentsLastReportV1 ??= { text: "" });
	let lastStop: string | undefined;
	const jobs = deps.jobs ?? SESSION_JOBS;
	const exitProcess = deps.exit ?? ((code: number) => process.exit(code));

	// WARNING: no session_shutdown precedes a forced exit; the state file gets its last write here.
	const exit = (code: number) => {
		flushChildState(pi);
		exitProcess(code);
	};

	function exitUnlessSuppressed() {
		if (!exitSuppressed) exit(0);
	}

	async function stopJobsAndExit() {
		const backstop = setTimeout(exitUnlessSuppressed, JOB_STOP_BACKSTOP_MS);
		exitTimer = backstop;

		try {
			await jobs.stopForExit();
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.error(`[pi-subagents] stopping background jobs before the forced exit failed: ${reason}`);
		} finally {
			clearTimeout(backstop);

			if (exitTimer === backstop) exitTimer = undefined;
		}

		if (exitSuppressed) jobs.reopen();
		exitUnlessSuppressed();
	}

	function armForcedExit() {
		exitTimer ??= setTimeout(() => {
			exitTimer = undefined;

			if (exitSuppressed) return;

			if (!jobs.any()) {
				exit(0);

				return;
			}

			void stopJobsAndExit();
		}, FORCED_EXIT_DELAY_MS);
	}

	function writeNeedsInput(message: string) {
		return deps.writeExitSignal(
			{
				type: "ping",
				name: childName(),
				message,
				outputTokens: deps.getOutputTokens(),
			},
			{ supersede: true },
		);
	}

	function writeOpenQuestion(open: OpenQuestion) {
		const writtenAsAsked = open.waitEnded === "declined";

		const report =
			!writtenAsAsked && lastReport.text ? `\n\nLast report before the run ended:\n${lastReport.text}` : "";

		const written = writeNeedsInput(`${open.body}${report}`);
		endOpenQuestion();

		return written;
	}

	function recordOpenQuestionAtEnd() {
		const open = openQuestion();

		if (!open || shutDown) return false;

		return writeOpenQuestion(open) === "accepted";
	}

	function endWithOpenQuestion(ctx: { shutdown: () => void }, cause: string, reader: string) {
		const open = openQuestion();

		if (!open) return "Your question is no longer open. Go on with your task.";

		if (exitSuppressed) {
			return `${cause} The operator holds this session, so it stays open and your question stays open: a later answer still reaches you, and when the session ends with the question open, the question is its outcome, "needs input", unless a time limit ends it. Stop here.`;
		}

		const written = writeOpenQuestion(open);
		outcomeDurable = true;

		deps.requestShutdown(ctx);
		armForcedExit();

		return written === "owned"
			? "A final outcome was already recorded for this session; it is closing now. Make no more tool calls."
			: `${cause} Your question is recorded as the outcome of this run, "needs input": ${reader}. This session is closing now; make no more tool calls.`;
	}

	pi.on("session_start", (event) => {
		shutDown = false;

		if (event.reason === "reload") return;
		forgetOpenQuestion();
		lastReport.text = "";
	});

	pi.on("message_end", (event: MessageEndEvent) => {
		if (event.message.role !== "assistant") return;
		lastStop = event.message.stopReason;
		const text = lastText(event.message);

		if (text) lastReport.text = text;
	});

	if (!mode.autoExit && !mode.isInteractive) {
		pi.on("agent_settled", (event: AgentSettledEvent) => {
			if (!event.aborted && lastStop !== "error" && lastStop !== "aborted") recordOpenQuestionAtEnd();
		});
	}

	// WARNING: runs before subagent-done's own session_shutdown handler, whose plain "done" then finds this record and leaves it. A declined question is written also when a /reload reset exitSuppressed: its mark survives the reload, the flag does not.
	pi.on("session_shutdown", (event) => {
		const held = exitSuppressed || openQuestion()?.waitEnded === "declined";

		if (event.reason !== "reload" && held && !shutDown) recordOpenQuestionAtEnd();

		shutDown = true;

		if (event.reason !== "reload") lastReport.text = "";
	});

	return {
		askAndEnd(question, reason, ctx) {
			releaseAnswerWaits();

			if (exitSuppressed) {
				// WARNING: while the operator holds the pane, "needs input" is written only when the session ends: the parent's watcher settles on any exit record and closes the pane (interactive-exit-wait.ts). Both callers leave this question open.
				if (openQuestion()?.id === question.id) endAnswerWait(question.id, "declined");

				return `Your parent cannot answer while you run (${reason}). The operator holds this session, so it stays open; when the session ends, your question is the outcome of this run, "needs input", unless a time limit ends it, and your parent reads it then. Stop here.`;
			}

			const written = writeNeedsInput(question.body);
			outcomeDurable = true;

			deps.requestShutdown(ctx);
			armForcedExit();

			return written === "owned"
				? "A final outcome was already recorded for this session; it is closing now. Make no more tool calls."
				: `Your parent cannot answer while you run (${reason}). Your question is recorded as the outcome of this run, "needs input": your parent reads it with your result and can resume you with the answer. This session is closing now; make no more tool calls.`;
		},
		recordOpenQuestionAtEnd,
		endAtReplyDeadline(ctx) {
			return endWithOpenQuestion(
				ctx,
				"No answer came by the reply deadline.",
				"your parent reads it with your result and can resume you with the answer",
			);
		},
		endWithoutParent(ctx) {
			return endWithOpenQuestion(
				ctx,
				"Your parent has no running process, so no answer can come.",
				"whoever resumes this session reads it and can answer in the task",
			);
		},
		suppressForcedExit() {
			exitSuppressed = true;

			if (exitTimer) {
				clearTimeout(exitTimer);
				exitTimer = undefined;
			}
		},
		rearmForcedExit() {
			if (openQuestion()?.waitEnded === "declined" && exitSuppressed) {
				recordOpenQuestionAtEnd();
				outcomeDurable = true;
			}

			if (outcomeDurable && exitSuppressed) {
				exitSuppressed = false;
				armForcedExit();
			}
		},
	} satisfies QuestionOutcome;
}
