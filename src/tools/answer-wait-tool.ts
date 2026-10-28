import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IncomingMessageDetails } from "../runtime/claimed-letter-recovery.ts";
import { armDeadline } from "../runtime/deadline-timer.ts";
import { watchParentPresence } from "../runtime/parent-presence-watch.ts";
import {
	answeredBy,
	onQuestionSettled,
	onWakeLetter,
	openQuestion,
	setWaitingForAnswer,
	type WakeLetter,
	wasWithdrawn,
	withdrawalReason,
} from "../runtime/open-question.ts";
import type { AnswerWaitDeclaration } from "./answer-wait-declaration.ts";
import type { QuestionOutcome } from "./question-outcome.ts";
import { SUBAGENT_TOOL_EXPOSURE, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "./tool-names.ts";

/**
 * `subagent_wait_answer`: a background (`pi -p`) child waits for its parent's
 * answer to its open question (ADR 0006, "Questions"; ticket 14). The model
 * calls it after asking, when it cannot go on without the answer.
 *
 * The wait is a tool call, inside the agent loop: Pi's print mode disposes the
 * session as soon as the prompt settles (`dist/modes/print-mode.js`), so a
 * hold after the run could never let the child continue, and a hold in
 * `agent_before_settle` gets no abort signal (ADR 0006, "Considered
 * options"). It ends in one of six ways:
 *
 * - The answer: the receiver shows the reply as a steer while the tool runs
 *   and marks the question answered; the tool returns, and the model reads the
 *   answer in its next request.
 * - A wake: the receiver shows a letter that is not a note (a request from
 *   any member the rules allow, or a question from this member's own child),
 *   as a request wakes an idle session (`wakesAnswerWait` in
 *   `open-question.ts`). The tool returns, the model reads the letter in its
 *   next request, and the question stays open with its deadline, so the model
 *   can wait again. A note waits for the wait to end, as everywhere else. A
 *   wake letter shown before the call and not yet in the session (a steer Pi
 *   still queues) returns the call at once: the tool boundary delivers it.
 *   A wait that starts in the request the closing cutoff added (the model
 *   asked its parent there) reopens the inbox (`InboxReceiver.reopenForWait`),
 *   so the answer is read; the next boundary cuts off again.
 * - The reply deadline (`src/runtime/reply-deadline.ts`), counted from when
 *   the child asked: the run ends as "needs input" with the question, never as
 *   a timeout (`QuestionOutcome.endAtReplyDeadline`; `terminate: true` and
 *   the forced exit).
 * - The parent gone: the wait polls the parent's presence
 *   (`src/runtime/parent-presence-watch.ts`, the evidence of
 *   `parent-presence.ts`), and two readings in a row without a running parent
 *   end the run the same way (`QuestionOutcome.endWithoutParent`): no answer
 *   can come, and whoever resumes the child reads the question.
 * - The call is stopped (its abort signal) or the session shuts down: Pi's
 *   SIGTERM handler in print mode disposes the session, which emits
 *   `session_shutdown` and aborts the run, so the process exits at once.
 * - The question is settled another way: a parallel call ended the run, or
 *   the `subagent_message` call that asked it withdrew it because the parent
 *   dropped it (the wait starts while the question is reserved, so it can run
 *   in the same batch as the question). A question that went out queued is
 *   decided by its late receipt (`late-receipt-watch.ts`): a plain drop
 *   withdraws it, and a decline ends the run with the question (`askAndEnd`),
 *   which ends this wait as settled.
 *
 * The deadline timer is referenced while the wait runs: nothing else keeps a
 * `pi -p` child's process alive while the tool awaits, and the parent waits
 * for its exit. It is cleared when the wait ends and at `session_shutdown`
 * (ADR 0006, "Transport", Watching).
 *
 * The wait is declared to the parent's idle clock for as long as it runs
 * (`answer-wait-declaration.ts`): a waiting child writes nothing, and without
 * the declaration `idle-timeout` would count the wait as silence. The
 * declaration is withdrawn in the same step that ends the wait, whatever ends
 * it, before the shutdown that may follow can exit the process.
 *
 * A wait cycle cannot form: a parent in a sync wait for this child declines
 * its question, which then takes the ask-and-end path, so no question is open
 * to wait for; and a parent's wait for this child's result refuses a child
 * whose question it has not answered (`src/runtime/unanswered-child-questions.ts`).
 *
 * Typebox-free: it runs in the child extension graph.
 */

type WaitEnd =
	| { end: "settled" }
	| { end: "deadline" }
	| { end: "parent-gone" }
	| { end: "stopped" }
	| { end: "woken"; letter: WakeLetter };

const MS_PER_SECOND = 1000;

function textResult(text: string, details: Record<string, string>): AgentToolResult<Record<string, string>> {
	return { content: [{ type: "text", text }], details };
}

/**
 * The wait for the open question, until it settles, a wake letter is shown,
 * its deadline passes, the parent is gone, `signal` aborts, or `shutdowns`
 * ends it.
 */
function waitForAnswer(
	question: { id: string; deadlineAt: number },
	parentGone: () => boolean,
	signal: AbortSignal | undefined,
	shutdowns: Set<() => void>,
	declaration: AnswerWaitDeclaration,
) {
	// Before any handle is armed: a refused declaration (a broken environment) ends as a plain tool error.
	declaration.begin(question.id, question.deadlineAt);

	return new Promise<WaitEnd>((resolve) => {
		const finish = (end: WaitEnd) => {
			declaration.end();
			timer.clear();
			presence.stop();
			stopListening();
			stopWakes();
			signal?.removeEventListener("abort", onAbort);
			shutdowns.delete(onShutdown);
			resolve(end);
		};

		const onAbort = () => finish({ end: "stopped" });
		const onShutdown = () => finish({ end: "stopped" });
		const timer = armDeadline(question.deadlineAt, () => finish({ end: "deadline" }), true);
		const presence = watchParentPresence(parentGone, () => finish({ end: "parent-gone" }));
		const stopListening = onQuestionSettled(() => finish({ end: "settled" }));
		const stopWakes = onWakeLetter((letter) => finish({ end: "woken", letter }));

		shutdowns.add(onShutdown);
		signal?.addEventListener("abort", onAbort, { once: true });

		if (signal?.aborted) onAbort();
	});
}

/** The sender of a wake letter, as the tool result names it. */
function senderName(letter: WakeLetter): string {
	if (letter.relation === "parent") return "your parent";
	const who = letter.from.agent ? `${letter.from.name} (${letter.from.agent})` : letter.from.name;

	return letter.relation === "child" ? `your child ${who}` : who;
}

/** The tool result of a wait a letter ended: the question stays open, so the model can wait again. */
function wokenText(letter: WakeLetter, questionId: string, arrival: string): string {
	return (
		`A ${letter.kind} from ${senderName(letter)} ${arrival}: it follows as a message. ` +
		`Your question ${questionId} stays open with its reply deadline: read the message, then call ${SUBAGENT_WAIT_ANSWER_TOOL_NAME} again when you still need the answer. ` +
		'A run that ends with the question open ends as "needs input".'
	);
}

export interface AnswerWaitDeps {
	outcome: QuestionOutcome;
	/** The reply deadline, counted from when the child asked (`src/runtime/reply-deadline.ts`). */
	deadlineMs: number;
	/** A wake letter the receiver showed that the session does not hold yet (`InboxReceiver.unreadWake`). */
	unreadWake: () => IncomingMessageDetails | undefined;
	/** Positive evidence that the parent session has no running process (`src/runtime/parent-presence.ts`). */
	parentGone: () => boolean;
	/** Read the inbox again when the closing cutoff stopped it (`InboxReceiver.reopenForWait`). */
	reopenInbox: () => void;
	/** The wait as the parent's idle clock sees it. */
	declaration: AnswerWaitDeclaration;
}

export function registerAnswerWaitTool(pi: ExtensionAPI, deps: AnswerWaitDeps): void {
	const { outcome, deadlineMs } = deps;
	const shutdowns = new Set<() => void>();
	const seconds = Math.round(deadlineMs / MS_PER_SECOND);

	pi.on("session_shutdown", () => {
		// Each end removes itself; a Set skips entries deleted during iteration.
		for (const end of shutdowns) end();
	});

	pi.registerTool({
		name: SUBAGENT_WAIT_ANSWER_TOOL_NAME,
		label: "Wait For Answer",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description:
			"Wait for your parent's answer to your open question (sent with subagent_message, kind question). " +
			"Call it only when you cannot go on without the answer. It returns when the answer arrives; the answer follows as a message. " +
			"It also returns when a request (or a question from your own child) arrives: read it, then call it again when you still need the answer. " +
			`At your reply deadline (${seconds} s after you asked) it ends your run as "needs input" with your question, and your parent can resume you with the answer. ` +
			"The wait counts as output for a no-output limit, so it cannot stop you before that deadline.",
		promptSnippet: "Wait for your parent's answer to your open question.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
			const open = openQuestion();

			if (!open) {
				throw new Error(
					'Refused: you have no open question to wait for. Its answer already arrived as a message, your run is ending with it as "needs input" (your parent waits for your result and cannot answer while you run), or you asked none. Go on with your task.',
				);
			}

			// After the closing cutoff nothing reads the inbox: the answer could only reach a resume.
			deps.reopenInbox();
			let ended: WaitEnd;

			if (openQuestion()?.id !== open.id) {
				// The reopen's drain showed the answer before this call could listen for it: nothing to wait for.
				ended = { end: "settled" };
			} else {
				// A wake Pi still queues ends this call now, before it could hold the letter back until the deadline.
				const unread = deps.unreadWake();

				if (unread) {
					return textResult(wokenText(unread, open.id, "is still queued for you"), {
						questionId: open.id,
						end: "woken",
					});
				}

				const deadlineAt = open.askedAt + deadlineMs;
				setWaitingForAnswer(true);

				try {
					ended = await waitForAnswer(
						{ id: open.id, deadlineAt },
						deps.parentGone,
						signal,
						shutdowns,
						deps.declaration,
					);
				} finally {
					setWaitingForAnswer(false);
				}
			}

			const { end } = ended;
			const details = { questionId: open.id, end };

			if (end === "deadline") {
				// Ends the loop when every tool in the batch agrees; the forced exit covers the rest.
				return { ...textResult(outcome.endAtReplyDeadline(ctx), details), terminate: true };
			}

			if (end === "parent-gone") {
				return { ...textResult(outcome.endWithoutParent(ctx), details), terminate: true };
			}

			if (end === "stopped") {
				throw new Error(`Stopped: the wait ended before the answer came. Your question ${open.id} stays open.`);
			}

			if (wasWithdrawn(open.id)) {
				const why = withdrawalReason(open.id) ?? "the subagent_message result that asked it says why.";

				return textResult(
					`Your question ${open.id} was not delivered, so no answer will come: ${why} Go on with your task.`,
					{
						...details,
						end: "withdrawn",
					},
				);
			}

			if (answeredBy(open.id) !== undefined) {
				// Also after a wake: the answer can be shown in the same drain, and the wait returns once.
				return textResult(
					`The answer to your question ${open.id} arrived: it follows as a message. Go on with your task.`,
					{ ...details, end: "answered" },
				);
			}

			// The wake letter was shown and the question is still open (checked now: a settle in the same drain wins).
			if (ended.end === "woken" && openQuestion()?.id === open.id) {
				return textResult(wokenText(ended.letter, open.id, "arrived while you waited"), details);
			}

			return {
				...textResult(
					`Your question ${open.id} is no longer open: your run is ending with it as "needs input". Make no more tool calls.`,
					details,
				),
				// The run ends with the question: no request after this batch (the forced exit covers the rest).
				terminate: true,
			};
		},
	});
}
