import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { armDeadline } from "../runtime/deadline-timer.ts";
import {
	answeredBy,
	onQuestionSettled,
	openQuestion,
	wasWithdrawn,
	withdrawalReason,
} from "../runtime/open-question.ts";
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
 * options"). It ends in one of four ways:
 *
 * - The answer: the receiver shows the reply as a steer while the tool runs
 *   and marks the question answered; the tool returns, and the model reads the
 *   answer in its next request.
 * - The reply deadline (`src/runtime/reply-deadline.ts`), counted from when
 *   the child asked: the run ends as "needs input" with the question, never as
 *   a timeout (`QuestionOutcome.endAtReplyDeadline`; `terminate: true` and
 *   the forced exit).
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
 * A wait cycle cannot form: a parent in a sync wait for this child declines
 * its question, which then takes the ask-and-end path, so no question is open
 * to wait for; and a parent's `subagent_wait` refuses a child whose question
 * it has not answered (`src/runtime/unanswered-child-questions.ts`).
 *
 * Typebox-free: it runs in the child extension graph.
 */

type WaitEnd = "answered" | "settled" | "withdrawn" | "deadline" | "stopped";

const MS_PER_SECOND = 1000;

function textResult(text: string, details: Record<string, string>): AgentToolResult<Record<string, string>> {
	return { content: [{ type: "text", text }], details };
}

/** The wait for the open question, until it settles, its deadline passes, `signal` aborts, or `shutdowns` ends it. */
function waitForAnswer(deadlineAt: number, signal: AbortSignal | undefined, shutdowns: Set<() => void>) {
	return new Promise<WaitEnd>((resolve) => {
		const finish = (end: WaitEnd) => {
			timer.clear();
			stopListening();
			signal?.removeEventListener("abort", onAbort);
			shutdowns.delete(onShutdown);
			resolve(end);
		};

		const onAbort = () => finish("stopped");
		const onShutdown = () => finish("stopped");
		const timer = armDeadline(deadlineAt, () => finish("deadline"), true);
		const stopListening = onQuestionSettled(() => finish("settled"));

		shutdowns.add(onShutdown);
		signal?.addEventListener("abort", onAbort, { once: true });

		if (signal?.aborted) onAbort();
	});
}

export function registerAnswerWaitTool(pi: ExtensionAPI, outcome: QuestionOutcome, deadlineMs: number): void {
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
			`At your reply deadline (${seconds} s after you asked) it ends your run as "needs input" with your question, and your parent can resume you with the answer.`,
		promptSnippet: "Wait for your parent's answer to your open question.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
			const open = openQuestion();

			if (!open) {
				throw new Error(
					'Refused: you have no open question to wait for. Its answer already arrived as a message, your run is ending with it as "needs input" (your parent waits for your result and cannot answer while you run), or you asked none. Go on with your task.',
				);
			}

			const deadlineAt = open.askedAt + deadlineMs;
			const end = await waitForAnswer(deadlineAt, signal, shutdowns);
			const details = { questionId: open.id, end };

			if (end === "deadline") {
				// Ends the loop when every tool in the batch agrees; the forced exit covers the rest.
				return { ...textResult(outcome.endAtReplyDeadline(ctx), details), terminate: true };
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

			if (answeredBy(open.id) === undefined) {
				return {
					...textResult(
						`Your question ${open.id} is no longer open: your run is ending with it as "needs input". Make no more tool calls.`,
						details,
					),
					// The run ends with the question: no request after this batch (the forced exit covers the rest).
					terminate: true,
				};
			}

			return textResult(
				`The answer to your question ${open.id} arrived: it follows as a message. Go on with your task.`,
				{ ...details, end: "answered" },
			);
		},
	});
}
