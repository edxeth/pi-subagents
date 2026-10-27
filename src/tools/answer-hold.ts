import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { armDeadline, type DeadlineTimer } from "../runtime/deadline-timer.ts";
import { openQuestion, setWaitingForAnswer } from "../runtime/open-question.ts";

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
 * - Escape in the pane, or any operator input, is an operator takeover: the
 *   hold ends, no automatic outcome follows, and `/auto-exit` re-arms the
 *   normal-end rules. Pi sends an extension no event for Escape while the
 *   session is idle, so the hold reads the raw terminal input
 *   (`ctx.ui.onTerminalInput`) and leaves Pi's own handling of the key alone.
 *
 * The deadline timer is `unref()`'d (the TUI keeps the process alive) and,
 * with the input listener, cleared when the hold ends: at the next run start,
 * at a takeover, and at `session_shutdown`.
 *
 * Typebox-free and free of pi-tui: it runs in the child extension graph.
 */

export interface AnswerHoldOptions {
	deadlineMs: number;
	isInteractive: boolean;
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

export function installAnswerHold(pi: ExtensionAPI, options: AnswerHoldOptions): AnswerHold {
	let timer: DeadlineTimer | undefined;
	let stopListening: (() => void) | undefined;
	let held: ExtensionContext | undefined;

	function release() {
		timer?.clear();
		timer = undefined;
		stopListening?.();
		stopListening = undefined;
		setWaitingForAnswer(false);
		const ctx = held;
		held = undefined;

		try {
			ctx?.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// The context is stale after a session replacement; its footer is gone with it.
		}
	}

	pi.on("agent_start", () => release());
	pi.on("session_shutdown", () => release());

	return {
		holdsAtEnd(ctx) {
			const open = openQuestion();

			if (!options.isInteractive || !open) return false;
			const deadlineAt = open.askedAt + options.deadlineMs;

			if (deadlineAt <= Date.now()) return false;
			release();
			held = ctx;
			setWaitingForAnswer(true);
			timer = armDeadline(
				deadlineAt,
				() => {
					release();
					options.endRun(ctx);
				},
				false,
			);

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
				`Waiting for your parent's answer to ${open.id} until ${clockTime(deadlineAt)}; Escape stops waiting`,
			);

			return true;
		},
		release,
	};
}
