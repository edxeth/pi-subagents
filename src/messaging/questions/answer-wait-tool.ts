import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentTag } from "../../agents/agent-tag.ts";
import {
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_TOOL_EXPOSURE,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
} from "../../tools/tool-names.ts";
import { refused } from "../../text/refusal.ts";
import type { AnswerWaits, OwnWaitEnd } from "./answer-wait.ts";
import {
	onWakeLetter,
	openQuestion,
	type OpenQuestion,
	settlementOf,
	takeUnreportedAnswer,
	type WakeLetter,
} from "./open-question.ts";
import type { QuestionOutcome } from "./question-outcome.ts";

type ToolWaitEnd = { end: OwnWaitEnd | "stopped" } | { end: "woken"; letter: WakeLetter; arrival: string };

const MS_PER_SECOND = 1000;

function textResult(text: string, details: Record<string, string>) {
	return { content: [{ type: "text", text }], details } satisfies AgentToolResult<Record<string, string>>;
}

async function waitForAnswer(
	waits: AnswerWaits,
	open: OpenQuestion,
	signal: AbortSignal | undefined,
	shutdowns: Set<() => void>,
) {
	const closers: Array<() => void> = [];

	try {
		return await new Promise<ToolWaitEnd>((resolve) => {
			const stop = () => resolve({ end: "stopped" });

			// WARNING: this wait's timer stays referenced: nothing else keeps a `pi -p` child alive while the wait runs.
			closers.push(
				waits.begin(
					{ id: open.id, deadlineAt: waits.deadlineOf(open) },
					{ keepsProcessAlive: true, onEnd: (end) => resolve({ end }) },
				),
				onWakeLetter((letter) => resolve({ end: "woken", letter, arrival: "arrived while you waited" })),
				() => signal?.removeEventListener("abort", stop),
				() => shutdowns.delete(stop),
			);
			shutdowns.add(stop);
			signal?.addEventListener("abort", stop, { once: true });

			if (signal?.aborted) stop();
		});
	} finally {
		for (const close of closers) close();
		waits.end();
	}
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
	waits: AnswerWaits;
	unreadWake: () => WakeLetter | undefined;
	reopenInbox: () => void;
}

function resultOf(id: string, ended: ToolWaitEnd, outcome: QuestionOutcome, ctx: ExtensionContext) {
	const details = { questionId: id, end: ended.end };

	switch (ended.end) {
		case "deadline":
			return { ...textResult(outcome.endAtReplyDeadline(ctx), details), terminate: true };
		case "parent-gone":
			return { ...textResult(outcome.endWithoutParent(ctx), details), terminate: true };
		case "stopped":
			throw new Error(`Stopped: the wait ended before the answer came. Your question ${id} stays open.`);
		case "woken":
			return textResult(wokenText(ended.letter, id, ended.arrival), details);
		case "answered":
			takeUnreportedAnswer();

			return textResult(
				`The answer to your question ${id} arrived: it follows as a message. Go on with your task.`,
				details,
			);
		case "withdrawn": {
			const settlement = settlementOf(id);
			const reason = settlement?.as === "withdrawn" ? settlement.reason : undefined;
			const why = reason ?? `the ${SUBAGENT_MESSAGE_TOOL_NAME} result that asked it says why.`;

			return textResult(
				`Your question ${id} was not delivered, so no answer will come: ${why} Go on with your task.`,
				details,
			);
		}

		default:
			return {
				...textResult(
					`Your question ${id} is no longer open: your run is ending with it as "needs input". Make no more tool calls.`,
					details,
				),
				terminate: true,
			};
	}
}

export function registerAnswerWaitTool(pi: ExtensionAPI, deps: AnswerWaitDeps) {
	const { waits } = deps;
	const shutdowns = new Set<() => void>();
	const seconds = Math.round(waits.deadlineMs / MS_PER_SECOND);

	async function endOfWait(open: OpenQuestion, signal: AbortSignal | undefined) {
		deps.reopenInbox();

		if (openQuestion()?.id === open.id) {
			const unread = deps.unreadWake();

			if (unread) {
				return { end: "woken", letter: unread, arrival: "is still queued for you" } satisfies ToolWaitEnd;
			}

			const ended = await waitForAnswer(waits, open, signal, shutdowns);

			// WARNING: one pass of the receiver can show a request and then the answer: the answer counts.
			if (ended.end !== "woken" || openQuestion()?.id === open.id) return ended;
		}

		return { end: settlementOf(open.id)?.as ?? "settled" } satisfies ToolWaitEnd;
	}

	pi.on("session_shutdown", () => {
		for (const end of shutdowns) end();
	});

	pi.registerTool({
		name: SUBAGENT_WAIT_ANSWER_TOOL_NAME,
		label: "Wait For Answer",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description:
			`Wait for your parent's answer to your open question (sent with ${SUBAGENT_MESSAGE_TOOL_NAME}, kind question). ` +
			"Call it only when you cannot go on without the answer. It returns when the answer arrives; the answer follows as a message. " +
			"It also returns when a request (or a question from your own child) arrives: read it, then call it again when you still need the answer. " +
			`At your reply deadline (${seconds} s after you asked) it ends your run as "needs input" with your question, and your parent can resume you with the answer. ` +
			"The wait counts as output for a no-output limit, so it cannot stop you before that deadline.",
		promptSnippet: "Wait for your parent's answer to your open question.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
			const open = openQuestion();

			if (open) return resultOf(open.id, await endOfWait(open, signal), deps.outcome, ctx);
			const answered = takeUnreportedAnswer();

			if (answered !== undefined) {
				return textResult(
					`The answer to your question ${answered} arrived: it follows as a message, or is already above. Go on with your task.`,
					{ questionId: answered, end: "answered" },
				);
			}

			throw new Error(
				refused(
					'you have no open question to wait for. Its answer already arrived as a message, your run is ending with it as "needs input" (your parent waits for your result and cannot answer while you run), or you asked none. Go on with your task.',
				),
			);
		},
	});
}
