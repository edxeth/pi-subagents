import { childName } from "../../launch-contract/child-launch-env.ts";
import type { AgentSettledEvent, ExtensionAPI, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { createForcedExit, type ForcedExitDeps } from "./forced-exit.ts";
import {
	endAnswerWait,
	endOpenQuestion,
	forgetOpenQuestion,
	type OpenQuestion,
	openQuestion,
	releaseAnswerWaits,
} from "./open-question.ts";
import type { JsonObject } from "../../session/session-json.ts";

const PARENT_READS_IT = "your parent reads it with your result and can resume you with the answer";

export interface QuestionOutcomeDeps extends ForcedExitDeps {
	writeExitSignal: (payload: JsonObject, opts?: { supersede?: boolean }) => "accepted" | "owned" | "no-session";
	requestShutdown: (ctx: { shutdown: () => void }) => void;
	getOutputTokens: () => number;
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
	const forcedExit = createForcedExit(pi, deps, mode.isInteractive && !mode.autoExit);
	let outcomeDurable = false;
	let shutDown = false;
	const lastReport = (globalThis.piSubagentsLastReportV1 ??= { text: "" });
	let lastStop: string | undefined;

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

	function endRun(ctx: { shutdown: () => void }, written: ReturnType<typeof writeNeedsInput>, ending: string) {
		outcomeDurable = true;
		deps.requestShutdown(ctx);
		forcedExit.arm();

		return written === "owned"
			? "A final outcome was already recorded for this session; it is closing now. Make no more tool calls."
			: `${ending} This session is closing now; make no more tool calls.`;
	}

	function endWithOpenQuestion(ctx: { shutdown: () => void }, cause: string, reader: string) {
		const open = openQuestion();

		if (!open) return "Your question is no longer open. Go on with your task.";

		if (forcedExit.suppressed()) {
			return `${cause} The operator holds this session, so it stays open and your question stays open: a later answer still reaches you, and when the session ends with the question open, the question is its outcome, "needs input", unless a time limit ends it. Stop here.`;
		}

		return endRun(
			ctx,
			writeOpenQuestion(open),
			`${cause} Your question is recorded as the outcome of this run, "needs input": ${reader}.`,
		);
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

	// WARNING: runs before subagent-done's own session_shutdown handler, whose plain "done" then finds this record and leaves it. A declined question is written also when a /reload reset the suppression: its mark survives the reload, the flag does not.
	pi.on("session_shutdown", (event) => {
		const held = forcedExit.suppressed() || openQuestion()?.waitEnded === "declined";

		if (event.reason !== "reload" && held && !shutDown) recordOpenQuestionAtEnd();

		shutDown = true;

		if (event.reason !== "reload") lastReport.text = "";
	});

	return {
		askAndEnd(question, reason, ctx) {
			releaseAnswerWaits();

			if (forcedExit.suppressed()) {
				// WARNING: while the operator holds the pane, "needs input" is written only when the session ends: the parent's watcher settles on any exit record and closes the pane (interactive-exit-wait.ts). Both callers leave this question open.
				if (openQuestion()?.id === question.id) endAnswerWait(question.id, "declined");

				return `Your parent cannot answer while you run (${reason}). The operator holds this session, so it stays open; when the session ends, your question is the outcome of this run, "needs input", unless a time limit ends it, and your parent reads it then. Stop here.`;
			}

			return endRun(
				ctx,
				writeNeedsInput(question.body),
				`Your parent cannot answer while you run (${reason}). Your question is recorded as the outcome of this run, "needs input": ${PARENT_READS_IT}.`,
			);
		},
		recordOpenQuestionAtEnd,
		endAtReplyDeadline(ctx) {
			return endWithOpenQuestion(ctx, "No answer came by the reply deadline.", PARENT_READS_IT);
		},
		endWithoutParent(ctx) {
			return endWithOpenQuestion(
				ctx,
				"Your parent has no running process, so no answer can come.",
				"whoever resumes this session reads it and can answer in the task",
			);
		},
		suppressForcedExit: () => forcedExit.suppress(),
		rearmForcedExit() {
			if (!forcedExit.suppressed()) return;

			if (openQuestion()?.waitEnded === "declined") {
				recordOpenQuestionAtEnd();
				outcomeDurable = true;
			}

			if (!outcomeDurable) return;
			forcedExit.allow();
			forcedExit.arm();
		},
	} satisfies QuestionOutcome;
}
