import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { armDeadline, type DeadlineTimer } from "../runtime/deadline-timer.ts";
import { onQuestionSettled, openQuestion, setWaitingForAnswer, wasWithdrawn } from "../runtime/open-question.ts";
import { type ParentPresenceWatch, watchParentPresence } from "../runtime/parent-presence-watch.ts";
import type { AnswerWaitDeclaration } from "./answer-wait-declaration.ts";

/**
 * An interactive auto-exit child whose question to its parent is open stays
 * open at the end of its run, as it does while its own children run (ADR
 * 0006, "Questions"; ticket 14). While it holds:
 *
 * - the answer starts a turn whatever its kind (`answersAwaitedQuestion` in
 *   `src/runtime/open-question.ts`), and the child goes on;
 * - at the reply deadline (`src/runtime/reply-deadline.ts`), counted from
 *   when the child asked, the run ends as at a normal end: the open-question
 *   check records "needs input" with the question, and the session closes;
 * - when the parent has no running process any more (two readings in a row of
 *   `src/runtime/parent-presence-watch.ts`), the run ends the same way: no
 *   answer can come, and whoever resumes the child reads the question;
 * - Escape in the pane, or any operator input, is an operator takeover: the
 *   hold ends, no automatic outcome follows, and `/auto-exit` re-arms the
 *   normal-end rules. Pi sends an extension no event for Escape while the
 *   session is idle, so the hold reads the raw terminal input
 *   (`ctx.ui.onTerminalInput`) and leaves Pi's own handling of the key alone.
 *
 * The deadline timer is `unref()`'d (the TUI keeps the process alive) and,
 * with the input listener, cleared when the hold ends: when its question is
 * answered or ended, at the next run start, at a takeover, and at
 * `session_shutdown`. A `/reload` keeps an autonomous hold: the old runtime
 * closes its handles, and the new one re-arms the hold at its `session_start`
 * with its own context and the original absolute deadline. A hold an operator
 * takeover released is not kept.
 *
 * The hold is declared to the parent's idle clock (`answer-wait-declaration.ts`):
 * a holding child writes nothing, and without the declaration `idle-timeout`
 * would count the hold as silence. The declaration lives as long as the hold:
 * a reload keeps it with the hold, and every end of the hold withdraws it.
 *
 * Typebox-free and free of pi-tui: it runs in the child extension graph.
 */

export interface AnswerHoldOptions {
	deadlineMs: number;
	isInteractive: boolean;
	/** Positive evidence that the parent session has no running process (`src/runtime/parent-presence.ts`). */
	parentGone(): boolean;
	/** The hold as the parent's idle clock sees it. */
	declaration: AnswerWaitDeclaration;
	/** The operator pressed Escape during the hold: the takeover of the auto-exit handler. */
	onEscape(ctx: ExtensionContext): void;
	/** The deadline passed while the session held: end the run as at a normal end. */
	endRun(ctx: ExtensionContext): void;
}

export interface AnswerHold {
	/** At a normal end of the run: true when the session stays open for the answer to its open question. */
	holdsAtEnd(ctx: ExtensionContext): boolean;
	/** End the hold without an outcome (an operator takeover). */
	release(): void;
}

const STATUS_KEY = "pi-subagent-answer-wait";

const ESC = "\u001b";

/** After ESC: the CSI-u form of a plain Escape press or repeat (kitty keyboard protocol); lock keys may be reported. */
const KITTY_ESCAPE = /^\[27(?:;(\d+)(?::[12])?)?u$/;

/** Caps Lock and Num Lock bits of a kitty modifier value (value - 1). */
const LOCK_BITS = 64 | 128;

/** Whether raw terminal input is a plain Escape key, in the legacy, kitty or modifyOtherKeys encoding. */
export function isEscapeKey(data: string): boolean {
	if (!data.startsWith(ESC)) return false;
	const rest = data.slice(ESC.length);

	// Legacy, then modifyOtherKeys.
	if (rest === "" || rest === "[27;1;27~") return true;
	const kitty = KITTY_ESCAPE.exec(rest);

	if (!kitty) return false;
	const modifiers = kitty[1] === undefined ? 0 : Number(kitty[1]) - 1;

	return (modifiers & ~LOCK_BITS) === 0;
}

function clockTime(epochMs: number): string {
	return new Date(epochMs).toTimeString().slice(0, "HH:MM:SS".length);
}

/** The hold as a reload sees it: the question it waits for and its absolute deadline. */
interface KeptHold {
	questionId: string;
	deadlineAt: number;
}

interface AnswerHoldSlot {
	kept: KeptHold | undefined;
}

declare global {
	/** Versioned like `piSubagentsOpenQuestionV1`: the runtimes before and after a `/reload` share it. */
	var piSubagentsAnswerHoldV1: AnswerHoldSlot | undefined;
}

function holdSlot(): AnswerHoldSlot {
	return (globalThis.piSubagentsAnswerHoldV1 ??= { kept: undefined });
}

export function installAnswerHold(pi: ExtensionAPI, options: AnswerHoldOptions): AnswerHold {
	let timer: DeadlineTimer | undefined;
	let presence: ParentPresenceWatch | undefined;
	let stopListening: (() => void) | undefined;
	let stopSettled: (() => void) | undefined;
	let held: ExtensionContext | undefined;

	/** Close this runtime's handles; the hold itself may live on in the next runtime (a reload). */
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
		} catch {
			// The context is stale after a session replacement; its footer is gone with it.
		}
	}

	function release() {
		closeHandles();
		setWaitingForAnswer(false);
		holdSlot().kept = undefined;
		options.declaration.end();
	}

	function arm(ctx: ExtensionContext, questionId: string, deadlineAt: number) {
		closeHandles();
		// Before the hold's own state: a refused declaration (a broken environment) arms nothing.
		options.declaration.begin(questionId, deadlineAt);
		held = ctx;
		holdSlot().kept = { questionId, deadlineAt };
		setWaitingForAnswer(true);
		// The answer ends the hold when it is shown: Pi prepares the run it wakes (compaction, before_agent_start) before agent_start.
		stopSettled = onQuestionSettled(() => {
			release();

			// A late plain drop withdrew the question (`late-receipt-watch.ts`): nothing is left to wait for, and no
			// turn comes, so the run ends now as at a normal end. A late decline ends it itself (the ask-and-end path).
			if (wasWithdrawn(questionId)) options.endRun(ctx);
		});

		/** The wait ends without the answer: the run ends as at a normal end, unless the question was answered or replaced. */
		const endUnanswered = () => {
			const current = openQuestion()?.id;
			release();

			// A stale deadline never closes an answered or replaced question.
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

				// Observe only: Pi keeps its own Escape handling.
				return undefined;
			});
		}

		ctx.ui.setStatus(
			STATUS_KEY,
			`Waiting for your parent's answer to ${questionId} until ${clockTime(deadlineAt)}; Escape stops waiting`,
		);
	}

	pi.on("agent_start", () => release());

	// A reload keeps an autonomous hold for the next runtime; any other end of the session drops it.
	pi.on("session_shutdown", (event) => {
		if (event.reason === "reload") closeHandles();
		else release();
	});

	// The runtime after a reload re-arms the kept hold with its own context, against the original deadline.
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
		holdsAtEnd(ctx) {
			const open = openQuestion();

			if (!options.isInteractive || !open) return false;
			const deadlineAt = open.askedAt + options.deadlineMs;

			if (deadlineAt <= Date.now()) return false;
			arm(ctx, open.id, deadlineAt);

			return true;
		},
		release,
	};
}
