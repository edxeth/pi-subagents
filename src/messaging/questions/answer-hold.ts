import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { armDeadline, type DeadlineTimer } from "../../child-run/timeout/deadline-timer.ts";
import { onQuestionSettled, openQuestion, setWaitingForAnswer, wasWithdrawn } from "./open-question.ts";
import { type ParentPresenceWatch, watchParentPresence } from "../../child/parent-presence-watch.ts";
import type { AnswerWaitDeclaration } from "./answer-wait-declaration.ts";

export interface AnswerHoldOptions {
	deadlineMs: number;
	isInteractive: boolean;
	parentGone(): boolean;
	declaration: AnswerWaitDeclaration;
	onEscape(ctx: ExtensionContext): void;
	endRun(ctx: ExtensionContext): void;
	endAtNormalEnd(ctx: ExtensionContext): void;
}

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
	let timer: DeadlineTimer | undefined;
	let presence: ParentPresenceWatch | undefined;
	let stopListening: (() => void) | undefined;
	let stopSettled: (() => void) | undefined;
	let held: ExtensionContext | undefined;

	function closeHandles() {
		timer?.clear();
		timer = undefined;
		presence?.stop();
		presence = undefined;
		stopListening?.();
		stopListening = undefined;
		stopSettled?.();
		stopSettled = undefined;
		const ctx = held;
		held = undefined;

		try {
			ctx?.ui.setStatus(STATUS_KEY, undefined);
		} catch {}
	}

	function release() {
		closeHandles();
		setWaitingForAnswer(false);
		holdSlot().kept = undefined;
		options.declaration.end();
	}

	function arm(ctx: ExtensionContext, questionId: string, deadlineAt: number) {
		closeHandles();
		options.declaration.begin(questionId, deadlineAt);
		held = ctx;
		holdSlot().kept = { questionId, deadlineAt };
		setWaitingForAnswer(true);
		stopSettled = onQuestionSettled(() => {
			release();

			if (wasWithdrawn(questionId)) options.endAtNormalEnd(ctx);
		});

		const endUnanswered = () => {
			const current = openQuestion()?.id;
			release();

			if (current === questionId) options.endRun(ctx);
		};

		timer = armDeadline(deadlineAt, endUnanswered, false);
		presence = watchParentPresence(() => options.parentGone(), endUnanswered);

		if (ctx.mode === "tui") {
			stopListening = ctx.ui.onTerminalInput((data) => {
				if (held && isEscapeKey(data)) {
					release();
					options.onEscape(ctx);
				}

				return undefined;
			});
		}

		ctx.ui.setStatus(
			STATUS_KEY,
			`Waiting for your parent's answer to ${questionId} until ${clockTime(deadlineAt)}; Escape stops waiting`,
		);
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
			const deadlineAt = open.askedAt + options.deadlineMs;

			if (deadlineAt <= Date.now()) return "expired";
			arm(ctx, open.id, deadlineAt);

			return "held";
		},
		release,
	} satisfies AnswerHold;
}
