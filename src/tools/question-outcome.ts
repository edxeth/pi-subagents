import type { AgentSettledEvent, ExtensionAPI, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { STOP_ESCALATION_MS } from "../runtime/background-job-group.ts";
import { type ForcedExitJobs, SESSION_JOBS } from "../runtime/background-jobs-session-end.ts";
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
 * - The parent gone while the child waits (`src/runtime/parent-presence-watch.ts`):
 *   no answer can come, so the run ends the same way, and whoever resumes the
 *   child reads the question.
 *
 * Once "needs input" is recorded for an open question, the question has ended:
 * a reply that comes later is a late reply (`src/runtime/reply-standing.ts`).
 *
 * The forced-exit timer is the one handle in this graph that is not
 * `unref()`'d (ADR 0006, "Transport", Watching): it must end a child whose
 * model keeps calling tools. An operator takeover clears it, `/auto-exit`
 * re-arms it while the outcome is recorded, and shutdown never clears it.
 * `process.exit` skips the shutdown handlers, which stop the session's
 * background jobs (ADR 0007), so a child that started jobs stops them first,
 * as its session's end would, and then exits.
 */

// ctx.shutdown() cannot interrupt a model that keeps emitting tool calls inside
// one response, and `terminate` ends the loop only when every tool in the batch
// agrees, so an ask-and-end question arms a hard backstop: the sidecar is
// already durable on disk, and exiting 0 lets the parent read it.
const FORCED_EXIT_DELAY_MS = 750;

// The stop of the jobs ends on its own timers (SIGKILL after STOP_ESCALATION_MS, a verdict half a second later);
// this backstop ends the process if the stop does not settle for another reason.
export const JOB_STOP_BACKSTOP_MS = STOP_ESCALATION_MS + 3000;

export interface QuestionOutcomeDeps {
	writeExitSignal: (payload: JsonObject, opts?: { supersede?: boolean }) => "accepted" | "owned" | "no-session";
	requestShutdown: (ctx: { shutdown: () => void }) => void;
	getOutputTokens: () => number;
	/** The session's background jobs, which the forced exit stops first (default: this process's jobs). */
	jobs?: ForcedExitJobs;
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
	/**
	 * The parent has no running process while the run waits for the answer:
	 * record "needs input" with the open question and stop the run as at the
	 * reply deadline. Returns the text of the tool result.
	 */
	endWithoutParent(ctx: { shutdown: () => void }): string;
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
	const jobs = deps.jobs ?? SESSION_JOBS;

	// Re-checked at every exit point: an operator who took over meanwhile owns the pane.
	function exitUnlessSuppressed() {
		if (!exitSuppressed) process.exit(0);
	}

	/** Stop the session's jobs as its end would, then exit; the backstop exits if the stop does not settle. */
	async function stopJobsAndExit(): Promise<void> {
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

		// An operator who took over during the stop keeps the session, and may start jobs again.
		if (exitSuppressed) jobs.reopen();
		exitUnlessSuppressed();
	}

	function armForcedExit() {
		exitTimer ??= setTimeout(() => {
			exitTimer = undefined;

			if (exitSuppressed) return;

			if (!jobs.any()) {
				process.exit(0);

				return;
			}

			void stopJobsAndExit();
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

	/**
	 * A wait for the answer ended without it (`cause`): record "needs input"
	 * with the open question and the last report, then stop the run as ask and
	 * end does; `reader` says who reads the question. Returns the tool result.
	 */
	function endWithOpenQuestion(ctx: { shutdown: () => void }, cause: string, reader: string): string {
		const open = openQuestion();

		if (!open) return "Your question is no longer open. Go on with your task.";
		const written = writeOpenQuestion(open.body);
		outcomeDurable = true;

		if (exitSuppressed) {
			return `${cause} Your question is recorded as the outcome of this run, "needs input". The operator holds this session, so it stays open. Stop here.`;
		}

		deps.requestShutdown(ctx);
		armForcedExit();

		return written === "owned"
			? "A final outcome was already recorded for this session; it is closing now. Make no more tool calls."
			: `${cause} Your question is recorded as the outcome of this run, "needs input": ${reader}. This session is closing now; make no more tool calls.`;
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
			if (outcomeDurable && exitSuppressed) {
				exitSuppressed = false;
				armForcedExit();
			}
		},
	};
}
