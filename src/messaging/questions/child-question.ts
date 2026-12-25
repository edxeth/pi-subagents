import type { AgentToolResult, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { childAutoExits, isInteractiveChild } from "../../launch-contract/child-launch-env.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "../../tools/tool-names.ts";
import { createLetterId, type LetterSender } from "../inbox.ts";
import type { MessageRecipient } from "../message-sender.ts";
import { readReceiptState } from "../receipt-state.ts";
import { refused } from "../../text/refusal.ts";
import type { AnswerWaits } from "./answer-wait.ts";
import {
	noteQueuedQuestion,
	noteQuestionTaken,
	openQuestion,
	type OpenQuestion,
	recordOpenQuestion,
	withdrawOpenQuestion,
} from "./open-question.ts";
import { askParent, lateQuestionPath, type QuestionLog, type QuestionPath, questionLog } from "./question-sender.ts";
import type { QuestionOutcome } from "./question-outcome.ts";

export interface ParentQuestion {
	recipient: MessageRecipient;
	sender: LetterSender;
	body: string;
	replyTo: string | undefined;
	log(entry: QuestionLog): void;
}

interface QuestionResultDetails {
	verdict: QuestionLog["verdict"] | "needs-input";
	messageId?: string;
	to: string;
	kind: "question";
	state?: string;
}

export type AskParent = (
	question: ParentQuestion,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
) => Promise<AgentToolResult<QuestionResultDetails>>;

export function recordsAskedQuestion(entry: SessionEntry, questionId: string) {
	if (
		entry.type !== "message" ||
		entry.message.role !== "toolResult" ||
		entry.message.toolName !== SUBAGENT_MESSAGE_TOOL_NAME
	) {
		return false;
	}

	const { details } = entry.message;

	return (
		details instanceof Object &&
		"kind" in details &&
		details.kind === "question" &&
		"messageId" in details &&
		details.messageId === questionId &&
		!("verdict" in details && details.verdict === "refused")
	);
}

function textResult(text: string, details: QuestionResultDetails) {
	return { content: [{ type: "text", text }], details } satisfies AgentToolResult<QuestionResultDetails>;
}

function busyNote(receipt: { state?: string }) {
	return readReceiptState(receipt.state).kind === "running"
		? "Your parent accepted it while running a tool and reads it only when that tool batch finishes. "
		: "";
}

const MS_PER_SECOND = 1000;

function waitHint({ env, waitTool, waits }: AskParentDeps) {
	const deadline = `at the reply deadline (${Math.round(waits.deadlineMs / MS_PER_SECOND)} s after you asked)`;

	if (waitTool) {
		return `When you cannot go on without the answer, call ${SUBAGENT_WAIT_ANSWER_TOOL_NAME}: it returns when the answer arrives, and ${deadline} it ends your run as "needs input" with this question.`;
	}

	if (isInteractiveChild(env) && childAutoExits(env)) {
		return `When you cannot go on without the answer, end your turn: this session stays open until the answer arrives and starts your next turn, and ${deadline} your run ends as "needs input" with this question.`;
	}

	if (isInteractiveChild(env)) {
		return `When you cannot go on without the answer, end your turn: this session stays open, and the answer starts your next turn when it arrives. ${deadline[0].toUpperCase()}${deadline.slice(1)} you are told that no answer came; the question stays open, and a later answer still starts your next turn.`;
	}

	return 'If your run ends before it arrives, the run ends as "needs input" with this question.';
}

const LATE_DECLINE_TYPE = "pi-subagent-question-declined";

const LATE_RECEIPT_POLL_MS = 250;

function installLateReceiptWatch(pi: ExtensionAPI, outcome: QuestionOutcome) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let current: ExtensionContext | undefined;
	let checking = false;

	function stop() {
		clearInterval(timer);
		timer = undefined;
		current = undefined;
	}

	async function settleLate(open: OpenQuestion, recipient: MessageRecipient, ctx: ExtensionContext) {
		const path = await lateQuestionPath(recipient, open.id, open.stopped === true);

		if (!path) return;

		if (path.path === "live") noteQuestionTaken(open.id);
		else if (path.path === "refused") withdrawOpenQuestion(open.id, path.text);
		else {
			const content = outcome.askAndEnd(open, path.reason, ctx);
			pi.sendMessage({ customType: LATE_DECLINE_TYPE, content, display: true }, { triggerTurn: false });
		}
	}

	async function read() {
		if (checking) return;
		const open = openQuestion();

		if (!current || !open?.queuedAt) {
			stop();

			return;
		}

		checking = true;

		try {
			await settleLate(open, open.queuedAt, current);
		} catch (error) {
			console.error(`pi-subagents: reading the late receipt of question ${open.id} failed: ${String(error)}`);
			stop();
		} finally {
			checking = false;
		}
	}

	function watch(ctx: ExtensionContext) {
		current = ctx;

		if (timer) return;
		timer = setInterval(() => void read(), LATE_RECEIPT_POLL_MS);
		timer.unref();
	}

	pi.on("session_start", (_event, ctx) => {
		if (openQuestion()?.queuedAt) watch(ctx);
	});

	pi.on("session_shutdown", () => stop());

	return watch;
}

export interface AskParentDeps {
	env: NodeJS.ProcessEnv;
	outcome: QuestionOutcome;
	waits: Pick<AnswerWaits, "deadlineMs" | "parentGone">;
	waitTool: boolean;
}

export function installAskParent(pi: ExtensionAPI, deps: AskParentDeps) {
	const { outcome, waits } = deps;
	const hint = waitHint(deps);
	const watchLateReceipt = installLateReceiptWatch(pi, outcome);

	return (async (question, signal, ctx) => {
		const open = openQuestion();

		if (open) {
			question.log({ verdict: "refused", id: undefined });

			throw new Error(
				refused(
					`your question ${open.id} to your parent is still open, and you can have one open question at a time. Wait for its answer, or put this question in your final report.`,
				),
			);
		}

		const id = createLetterId();
		recordOpenQuestion({ id, body: question.body, askedAt: Date.now() });
		let path: QuestionPath;

		try {
			path = await askParent(
				question.recipient,
				question.sender,
				{ id, body: question.body, replyTo: question.replyTo },
				waits.parentGone,
				{ signal },
			);
		} catch (error) {
			withdrawOpenQuestion(id);
			throw error;
		}

		question.log(questionLog(path));

		if (path.path === "unresolved") throw path.error;

		const to = question.recipient.label;

		if (path.path === "refused") {
			withdrawOpenQuestion(id);

			return textResult(path.text, { verdict: "refused", to, kind: "question" });
		}

		if (path.path === "live") {
			const { receipt } = path;

			if (receipt.verdict === "queued") {
				noteQueuedQuestion(id, question.recipient, signal?.aborted === true);
				watchLateReceipt(ctx);
			}

			const details: QuestionResultDetails = {
				verdict: receipt.verdict,
				messageId: receipt.messageId,
				to,
				kind: "question",
			};

			if (receipt.state !== undefined) details.state = receipt.state;

			return textResult(
				`${receipt.text} ${busyNote(receipt)}Your question is open: keep working on what does not need the answer; it arrives as a message with reply_to ${receipt.messageId}. ${hint}`,
				details,
			);
		}

		const text = outcome.askAndEnd({ id, body: question.body }, path.reason, ctx);

		return {
			...textResult(text, { verdict: "needs-input", messageId: path.messageId, to, kind: "question" }),
			terminate: true,
		};
	}) satisfies AskParent;
}
