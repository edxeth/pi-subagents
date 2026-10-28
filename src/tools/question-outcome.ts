import type { AgentSettledEvent, ExtensionAPI, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { endOpenQuestion, forgetOpenQuestion, openQuestion, releaseAnswerWaits } from "../runtime/open-question.ts";
import type { JsonObject } from "../session/session-json.ts";

/**
 * The "needs input" outcome of a child's question (ADR 0006, "Questions" and
 * "Terminal outcome precedence"), in the child extension graph. The outcome is
 * the `ping` payload of the `.exit` sidecar, which the parent reads as before.
 *
 * - Ask and end: the parent cannot answer live. The outcome is recorded at
 *   once, before the run stops; the session is asked to shut down, and a
 *   750 ms forced exit backs that up.
 * - The open-question check: a live question still open at a normal end of
 *   the run (the model ends its turn, or `subagent_done`) records "needs
 *   input" with the question and the last report. It runs first, behind the
 *   operator-takeover guard, and never in a shutdown that a cancel, a time
 *   limit or a crash causes: those emit `session_shutdown`, after which it
 *   records nothing.
 * - The reply deadline (ticket 14): `subagent_wait_answer` reached it with
 *   the question still open. The run ends as "needs input" with the question
 *   and the last report, as an ask-and-end question does, never as a timeout.
 *
 * Once "needs input" is recorded for an open question, the question has ended:
 * a reply that comes later is a late reply (`src/runtime/reply-standing.ts`).
 *
 * The forced-exit timer is the one handle in this graph that is not
 * `unref()`'d (ADR 0006, "Transport", Watching): it must end a child whose
 * model keeps calling tools. An operator takeover clears it, `/auto-exit`
 * re-arms it while the outcome is recorded, and shutdown never clears it.
 */

// ctx.shutdown() cannot interrupt a model that keeps emitting tool calls inside
// one response, and `terminate` ends the loop only when every tool in the batch
// agrees, so an ask-and-end question arms a hard backstop: the sidecar is
// already durable on disk, and exiting 0 lets the parent read it.
const FORCED_EXIT_DELAY_MS = 750;

export interface QuestionOutcomeDeps {
	writeExitSignal: (payload: JsonObject, opts?: { supersede?: boolean }) => "accepted" | "owned" | "no-session";
	requestShutdown: (ctx: { shutdown: () => void }) => void;
	getOutputTokens: () => number;
}

export interface QuestionOutcome {
	/**
	 * Ask and end: record "needs input" with `question`, then stop the run unless
	 * an operator holds the session. Returns the text of the tool result.
	 */
	askAndEnd(question: string, reason: string, ctx: { shutdown: () => void }): string;
	/** The open-question check at a normal end: true when an open question made the outcome "needs input". */
	recordOpenQuestionAtEnd(): boolean;
	/**
	 * The reply deadline passed while the run waited for the answer: record
	 * "needs input" with the open question, then stop the run as ask and end
	 * does. Returns the text of the tool result.
	 */
	endAtReplyDeadline(ctx: { shutdown: () => void }): string;
	/** Operator takeover: the pane is theirs; cancel any pending forced exit. */
	suppressForcedExit(): void;
	/** `/auto-exit` re-enabled autonomous closing: enforce a recorded ask-and-end outcome again. */
	rearmForcedExit(): void;
}

/** How the child runs: the takeover guard exists only with auto-exit, and an attended pane is the operator's. */
export interface QuestionOutcomeMode {
	autoExit: boolean;
	isInteractive: boolean;
}

function lastText(message: MessageEndEvent["message"]): string {
	if (message.role !== "assistant") return "";

	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
}

declare global {
	/** The last report of the run; versioned like `piSubagentsOpenQuestionV1`, so a `/reload` keeps it with the question. */
	var piSubagentsLastReportV1: { text: string } | undefined;
}

export function installQuestionOutcome(
	pi: ExtensionAPI,
	deps: QuestionOutcomeDeps,
	mode: QuestionOutcomeMode,
): QuestionOutcome {
	let exitTimer: ReturnType<typeof setTimeout> | undefined;
	// An attended interactive child (no auto-exit) is the operator's from the start, like a takeover.
	let exitSuppressed = mode.isInteractive && !mode.autoExit;
	let outcomeDurable = false;
	let shutDown = false;
	const lastReport = (globalThis.piSubagentsLastReportV1 ??= { text: "" });
	let lastStop: string | undefined;

	function armForcedExit() {
		exitTimer ??= setTimeout(() => {
			exitTimer = undefined;

			// Re-checked at fire time: an operator who took over during the delay owns the pane.
			if (exitSuppressed) return;
			process.exit(0);
		}, FORCED_EXIT_DELAY_MS);
	}

	function writeNeedsInput(message: string) {
		return deps.writeExitSignal(
			{
				type: "ping",
				name: process.env.PI_SUBAGENT_NAME ?? "subagent",
				message,
				outputTokens: deps.getOutputTokens(),
			},
			// "Needs input" may replace a recorded failure, never another outcome.
			{ supersede: true },
		);
	}

	/** Record "needs input" with the open question and the last report; the question has ended then. */
	function writeOpenQuestion(body: string) {
		const report = lastReport.text ? `\n\nLast report before the run ended:\n${lastReport.text}` : "";
		const written = writeNeedsInput(`${body}${report}`);
		endOpenQuestion();

		return written;
	}

	function recordOpenQuestionAtEnd(): boolean {
		const open = openQuestion();

		if (!open || shutDown) return false;

		return writeOpenQuestion(open.body) === "accepted";
	}

	pi.on("session_start", (event) => {
		shutDown = false;

		// A reload keeps the run, its question and its last report; any other start is another session.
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

	// A background child without auto-exit ends its run when Pi settles; with auto-exit, and in an interactive
	// pane, the auto-exit handler in `subagent-done.ts` runs the check behind its takeover guard.
	if (!mode.autoExit && !mode.isInteractive) {
		pi.on("agent_settled", (event: AgentSettledEvent) => {
			// A stopped run or one that ended on a provider error is not a normal end.
			if (!event.aborted && lastStop !== "error" && lastStop !== "aborted") recordOpenQuestionAtEnd();
		});
	}

	// Never clears the forced exit: a recorded outcome must still end the process.
	pi.on("session_shutdown", (event) => {
		shutDown = true;

		if (event.reason !== "reload") lastReport.text = "";
	});

	return {
		askAndEnd(question, reason, ctx) {
			const written = writeNeedsInput(question);
			outcomeDurable = true;
			// The question travels in the outcome: a wait batched with it returns now, before the forced exit.
			releaseAnswerWaits();

			if (exitSuppressed) {
				return written === "owned"
					? "A final outcome was already recorded for this session. Stop here."
					: `Your parent cannot answer while you run (${reason}). Your question is recorded as the outcome of this run, "needs input". The operator holds this session, so it stays open; your parent reads the question when the session ends. Stop here.`;
			}

			deps.requestShutdown(ctx);
			// Both "accepted" and "owned" leave a durable outcome the parent reads on exit.
			armForcedExit();

			return written === "owned"
				? "A final outcome was already recorded for this session; it is closing now. Make no more tool calls."
				: `Your parent cannot answer while you run (${reason}). Your question is recorded as the outcome of this run, "needs input": your parent reads it with your result and can resume you with the answer. This session is closing now; make no more tool calls.`;
		},
		recordOpenQuestionAtEnd,
		endAtReplyDeadline(ctx) {
			const open = openQuestion();

			if (!open) return "Your question is no longer open. Go on with your task.";
			const written = writeOpenQuestion(open.body);
			outcomeDurable = true;

			if (exitSuppressed) {
				return `No answer came by the reply deadline. Your question is recorded as the outcome of this run, "needs input". The operator holds this session, so it stays open. Stop here.`;
			}

			deps.requestShutdown(ctx);
			armForcedExit();

			return written === "owned"
				? "A final outcome was already recorded for this session; it is closing now. Make no more tool calls."
				: `No answer came by the reply deadline. Your question is recorded as the outcome of this run, "needs input": your parent reads it with your result and can resume you with the answer. This session is closing now; make no more tool calls.`;
		},
		suppressForcedExit() {
			exitSuppressed = true;

			if (exitTimer) {
				clearTimeout(exitTimer);
				exitTimer = undefined;
			}
		},
		rearmForcedExit() {
			if (outcomeDurable && exitSuppressed) {
				exitSuppressed = false;
				armForcedExit();
			}
		},
	};
}
