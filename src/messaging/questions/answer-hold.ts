import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AnswerWaits } from "./answer-wait.ts";
import { type AnswerWaitEnd, openQuestion } from "./open-question.ts";

export interface AnswerHoldOptions {
	waits: AnswerWaits;
	isInteractive: boolean;
	onUnanswered(ctx: ExtensionContext, end: UnansweredHoldEnd): void;
}

type UnansweredHoldEnd = Extract<AnswerWaitEnd, "escape" | "deadline" | "parent-gone" | "withdrawn">;

type AnswerHoldAtEnd = "held" | "expired" | "none";

interface AnswerHold {
	holdAtEnd(ctx: ExtensionContext): AnswerHoldAtEnd;
	release(): void;
}

const STATUS_KEY = "pi-subagent-answer-wait";

const ESC = "\u001b";

const KITTY_ESCAPE = /^\[27(?:;(\d+)(?::[12])?)?u$/;

const LOCK_BITS = 64 | 128;

export function isEscapeKey(data: string) {
	if (!data.startsWith(ESC)) return false;
	const rest = data.slice(ESC.length);

	if (rest === "" || rest === "[27;1;27~") return true;
	const kitty = KITTY_ESCAPE.exec(rest);

	if (!kitty) return false;
	const modifiers = kitty[1] === undefined ? 0 : Number(kitty[1]) - 1;

	return (modifiers & ~LOCK_BITS) === 0;
}

function clockTime(epochMs: number) {
	return new Date(epochMs).toTimeString().slice(0, "HH:MM:SS".length);
}

interface KeptHold {
	questionId: string;
	deadlineAt: number;
}

interface AnswerHoldSlot {
	kept: KeptHold | undefined;
}

declare global {
	var piSubagentsAnswerHoldV1: AnswerHoldSlot | undefined;
}

function holdSlot() {
	return (globalThis.piSubagentsAnswerHoldV1 ??= { kept: undefined });
}

export function installAnswerHold(pi: ExtensionAPI, options: AnswerHoldOptions) {
	const { waits } = options;
	let closeHeld: (() => void) | undefined;

	function closeHandles() {
		closeHeld?.();
		closeHeld = undefined;
	}

	function release() {
		closeHandles();
		holdSlot().kept = undefined;
		waits.end();
	}

	function arm(ctx: ExtensionContext, questionId: string, deadlineAt: number) {
		closeHandles();

		const closeWait = waits.begin(
			{ id: questionId, deadlineAt },
			{
				keepsProcessAlive: false,
				onEnd(end) {
					release();

					if (end !== "answered" && end !== "settled") options.onUnanswered(ctx, end);
				},
			},
		);

		const stopListening =
			ctx.mode === "tui"
				? ctx.ui.onTerminalInput((data) => {
						if (isEscapeKey(data)) {
							release();
							options.onUnanswered(ctx, "escape");
						}

						return undefined;
					})
				: undefined;

		holdSlot().kept = { questionId, deadlineAt };

		ctx.ui.setStatus(
			STATUS_KEY,
			`Waiting for your parent's answer to ${questionId} until ${clockTime(deadlineAt)}; Escape stops waiting`,
		);

		closeHeld = () => {
			closeWait();
			stopListening?.();
			ctx.ui.setStatus(STATUS_KEY, undefined);
		};
	}

	pi.on("agent_start", () => release());

	pi.on("session_shutdown", (event) => {
		if (event.reason === "reload") closeHandles();
		else release();
	});

	pi.on("session_start", (event, ctx) => {
		const kept = holdSlot().kept;

		if (!kept) return;

		if (event.reason !== "reload" || !options.isInteractive || openQuestion()?.id !== kept.questionId) {
			release();

			return;
		}

		arm(ctx, kept.questionId, kept.deadlineAt);
	});

	return {
		holdAtEnd(ctx) {
			const open = openQuestion();

			if (!options.isInteractive || !open) return "none";
			const deadlineAt = waits.deadlineOf(open);

			if (deadlineAt <= Date.now()) return "expired";
			arm(ctx, open.id, deadlineAt);

			return "held";
		},
		release,
	} satisfies AnswerHold;
}
