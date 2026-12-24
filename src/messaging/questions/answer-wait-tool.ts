import { agentTag } from "../../agents/agent-tag.ts";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IncomingMessageDetails } from "../claimed-letter-recovery.ts";
import { armDeadline } from "../../child-run/timeout/deadline-timer.ts";
import { watchParentPresence } from "../../child/parent-presence-watch.ts";
import {
	answeredBy,
	onQuestionSettled,
	onWakeLetter,
	openQuestion,
	setWaitingForAnswer,
	type WakeLetter,
	wasWithdrawn,
	withdrawalReason,
	takeUnreportedAnswer,
} from "./open-question.ts";
import type { AnswerWaitDeclaration } from "./answer-wait-declaration.ts";
import type { QuestionOutcome } from "./question-outcome.ts";
import { SUBAGENT_TOOL_EXPOSURE, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "../../tools/tool-names.ts";

type WaitEnd =
	| { end: "settled" }
	| { end: "deadline" }
	| { end: "parent-gone" }
	| { end: "stopped" }
	| { end: "woken"; letter: WakeLetter };

const MS_PER_SECOND = 1000;

function textResult(text: string, details: Record<string, string>) {
	return { content: [{ type: "text", text }], details } satisfies AgentToolResult<Record<string, string>>;
}

function waitForAnswer(
	question: { id: string; deadlineAt: number },
	parentGone: () => boolean,
	signal: AbortSignal | undefined,
	shutdowns: Set<() => void>,
	declaration: AnswerWaitDeclaration,
) {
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
		// WARNING: this timer stays referenced: nothing else keeps a `pi -p` child alive while the wait runs.
		const timer = armDeadline(question.deadlineAt, () => finish({ end: "deadline" }), true);
		const presence = watchParentPresence(parentGone, () => finish({ end: "parent-gone" }));
		const stopListening = onQuestionSettled(() => finish({ end: "settled" }));
		const stopWakes = onWakeLetter((letter) => finish({ end: "woken", letter }));

		shutdowns.add(onShutdown);
		signal?.addEventListener("abort", onAbort, { once: true });

		if (signal?.aborted) onAbort();
	});
}

function senderName(letter: WakeLetter) {
	if (letter.relation === "parent") return "your parent";
	const who = letter.from.agent ? `${letter.from.name} ${agentTag(letter.from.agent)}` : letter.from.name;

	return letter.relation === "child" ? `your child ${who}` : who;
}

function wokenText(letter: WakeLetter, questionId: string, arrival: string) {
	return (
		`A ${letter.kind} from ${senderName(letter)} ${arrival}: it follows as a message. ` +
		`Your question ${questionId} stays open with its reply deadline: read the message, then call ${SUBAGENT_WAIT_ANSWER_TOOL_NAME} again when you still need the answer. ` +
		'A run that ends with the question open ends as "needs input".'
	);
}

export interface AnswerWaitDeps {
	outcome: QuestionOutcome;
	deadlineMs: number;
	unreadWake: () => IncomingMessageDetails | undefined;
	parentGone: () => boolean;
	reopenInbox: () => void;
	declaration: AnswerWaitDeclaration;
}

export function registerAnswerWaitTool(pi: ExtensionAPI, deps: AnswerWaitDeps) {
	const { outcome, deadlineMs } = deps;
	const shutdowns = new Set<() => void>();
	const seconds = Math.round(deadlineMs / MS_PER_SECOND);

	pi.on("session_shutdown", () => {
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
				const answered = takeUnreportedAnswer();

				if (answered !== undefined) {
					return textResult(
						`The answer to your question ${answered} arrived: it follows as a message, or is already above. Go on with your task.`,
						{ questionId: answered, end: "answered" },
					);
				}

				throw new Error(
					'Refused: you have no open question to wait for. Its answer already arrived as a message, your run is ending with it as "needs input" (your parent waits for your result and cannot answer while you run), or you asked none. Go on with your task.',
				);
			}

			deps.reopenInbox();
			let ended: WaitEnd;

			if (openQuestion()?.id !== open.id) {
				ended = { end: "settled" };
			} else {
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
				takeUnreportedAnswer();

				return textResult(
					`The answer to your question ${open.id} arrived: it follows as a message. Go on with your task.`,
					{ ...details, end: "answered" },
				);
			}

			if (ended.end === "woken" && openQuestion()?.id === open.id) {
				return textResult(wokenText(ended.letter, open.id, "arrived while you waited"), details);
			}

			return {
				...textResult(
					`Your question ${open.id} is no longer open: your run is ending with it as "needs input". Make no more tool calls.`,
					details,
				),
				terminate: true,
			};
		},
	});
}
