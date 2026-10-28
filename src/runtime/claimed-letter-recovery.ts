import type { CustomMessageEntryDraft, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ClaimedLetter, deleteClaimedLetter, type Letter, listClaimedLetters } from "../session/inbox.ts";
import { createRecordedLetterScanner, letterIdsInSession } from "../session/inbox-transcript.ts";
import { renderedBytes } from "./delivery-window.ts";
import { SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

/**
 * The "Recover" row of ADR 0006, "Transport": a claimed letter lives in the
 * inbox's `claimed/` folder until the receiver's transcript file records it,
 * and a letter the session does not hold when it should is shown again. This
 * is the only mechanism that makes a letter survive a crash, an Escape or a
 * reload; the receiver sends letters with plain `sendMessage`, never through
 * the Escape adapter of child results (`steer-survives-escape.ts`), so no
 * second mechanism can show a letter again.
 *
 * When the session must hold a shown letter (its due run, `dueAtRun`, counted
 * by `DeliveryState.runs`), from Pi's dispatch (`AgentSession.sendCustomMessage`,
 * Pi 1.2.0 and 1.4.0):
 *
 * - A quiet append (`triggerTurn: false`) is in the session at once while
 *   idle; during a run Pi holds it and appends it when the turn or the run
 *   ends, before `agent_settled`, also when the run was aborted.
 * - The closing cutoff's entries are committed at the settle boundary.
 * - A steer into a live agent loop is recorded at the next tool boundary;
 *   a run settles normally only with an empty queue. The receiver steers only
 *   into a live, not aborted loop (`receiver-delivery-state.ts`).
 * - A wake starts the next run, which records the letter as its first message
 *   right after its `agent_start`; so the letter is due at that run's settle,
 *   and a wake deferred while `agent_settled` runs is never checked early.
 *
 * At each `agent_settled`, a due letter that the session does not hold was
 * lost: Escape in the TUI clears Pi's queues before it aborts the run
 * (`restoreQueuedMessagesToEditor({ abort: true })`), for Escape and for an
 * extension's `ctx.abort()`. It is shown again: without a turn after an
 * aborted run, and as a normal send otherwise. Other modes keep the queue on
 * an abort and land a queued steer in the next run, so there the letter is due
 * one run later instead. At consumer start, every claimed letter this process
 * does not track (a crash, or a claim by an older runtime) is checked against
 * the session (loaded from the file after a crash or resume) and shown again
 * without a turn when missing.
 *
 * `/reload` replaces the receiver's runtime but keeps the session and this
 * process-wide map, so the new runtime's start skips the tracked letters. The
 * TUI allows a reload while an earlier extension's `agent_settled` handler
 * waits (Pi already reports idle); Pi then runs the replaced runtime's handler
 * for that settle with a context the reload made invalid, and the new runtime
 * never sees that settle. So the replaced runtime makes the settle's check at
 * its reload shutdown, while its context is still valid: in the TUI a run
 * settles normally only with an empty queue and an abort clears the queue, so
 * a due letter the session does not hold by then was lost, and it is shown
 * again without a turn. A letter due at a later run (a wake Pi deferred, which
 * it keeps across the reload) is left to that run's settle. Outside the TUI
 * the queue survives the reload and nothing is shown. The replaced runtime's
 * late settle handler does nothing.
 *
 * When the receiver stops checking a letter: when the transcript file records
 * it (the letter is deleted), or, in a session without a file (a `no-session`
 * child, a top-level `--no-session` session), at the first check after the
 * session holds it (`releaseHeld`, at every drain, `turn_end` and settle):
 * such a letter is deleted then, because the session cannot be resumed and the
 * sender's in-flight limit counts a claimed letter as unread (ADR 0006,
 * "Session without a file"); waiting for a settle would block the senders of
 * an idle receiver, whose next run needs their request. Letters of another
 * session's inbox are dropped from tracking at session start; that session
 * takes them over when it starts again.
 *
 * A letter shown again gets no new receipt (its sender was answered when it
 * was first claimed). Until the session holds it, the delivery window counts it
 * (`unheld`), as it counts every shown letter the session does not hold yet.
 * Typebox-free: it runs in the child extension graph.
 */

/** The details of a shown letter; `letterId` is what the transcript check matches. */
export interface IncomingMessageDetails {
	letterId: string;
	kind: Letter["kind"];
	relation: EnvelopeRelation;
	from: { name: string; agent: string };
	replyTo: string | undefined;
}

export type IncomingMessage = Omit<CustomMessageEntryDraft, "type"> & { details: IncomingMessageDetails };

/** A letter this process showed and whose record it waits for. */
interface ShownLetter {
	inbox: string;
	/** The claimed file, deleted once the transcript file records the letter. */
	path: string;
	/** What to show again; undefined for a letter the session already held when this process took it over. */
	message: IncomingMessage | undefined;
	/** The run whose settle must find the letter in the session; before it settles, the letter may be in flight. */
	dueAtRun: number;
}

/** The part of the receiver's reload slot this module owns: one map per process, so a reload keeps what was shown. */
export interface RecoverySlot {
	shown?: Map<string, ShownLetter>;
}

/** Where the letters are: the receiver's inbox and the session file that records them, if any. */
interface RecoveryPlace {
	inbox: string;
	transcript: string | undefined;
}

/**
 * A claimed letter rebuilt for showing, the reason the receiver drops it, or
 * `declined`: intake already removed it with its receipt (a question the
 * session cannot answer live, `question-intake.ts`).
 */
export type RebuiltLetter = { message: IncomingMessage } | { refusal: string } | { declined: true };

export interface ClaimedLetterRecovery {
	/** A letter just shown; `startsRun`: the send starts the next run (a wake). */
	track(inbox: string, claimed: ClaimedLetter, message: IncomingMessage, startsRun: boolean): void;
	/** Delete the claimed letters the transcript file records since the last check, then `releaseHeld`. */
	acknowledge(ctx: ExtensionContext, transcript: string | undefined): void;
	/** In a session without a file: delete the claimed letters the session holds. */
	releaseHeld(ctx: ExtensionContext): void;
	/** The letters of `inbox` shown and not known to be held, by id, with their rendered bytes (`delivery-window.ts`). */
	unheld(inbox: string): Map<string, number>;
	/** The first letter of `inbox` shown, not among the `held` ids the session holds, and not a note: it wakes a wait that starts now. */
	unreadWake(inbox: string, held: ReadonlySet<string>): IncomingMessageDetails | undefined;
	/** At `agent_settled`: show again the due letters the session does not hold. */
	settled(ctx: ExtensionContext, place: RecoveryPlace, aborted: boolean): void;
	/** At the reload shutdown, in the TUI: show again, without a turn, the due letters the session does not hold. */
	reloading(ctx: ExtensionContext, place: RecoveryPlace): void;
	/** At consumer start: take over the claimed letters this process does not track; drop the ones `rebuild` refuses. */
	recover(
		ctx: ExtensionContext,
		place: RecoveryPlace,
		rebuild: (claimed: ClaimedLetter) => RebuiltLetter,
		drop: (claimed: ClaimedLetter, reason: string) => void,
	): void;
	/** At session start: stop tracking letters of another session's inbox. */
	keepOnly(inbox: string): void;
}

export interface RecoveryDeps {
	pi: Pick<ExtensionAPI, "sendMessage">;
	/** Runs started in this process (`DeliveryState.runs`). */
	runs(): number;
	/** Whether a letter shown again after a normal settle starts a turn (a request to an awake interactive session). */
	wakes(message: IncomingMessage, ctx: ExtensionContext): boolean;
}

/** The letter ids the session holds now. */
function held(ctx: ExtensionContext): Set<string> {
	return letterIdsInSession(ctx.sessionManager.getEntries(), SUBAGENT_MESSAGE_CUSTOM_TYPE);
}

export function trackClaimedLetters(slot: RecoverySlot, deps: RecoveryDeps): ClaimedLetterRecovery {
	const shown = (slot.shown ??= new Map());
	const scanner = createRecordedLetterScanner(SUBAGENT_MESSAGE_CUSTOM_TYPE);

	function showAgain(letter: ShownLetter, message: IncomingMessage, ctx: ExtensionContext, quietly: boolean): void {
		const wakes = !quietly && deps.wakes(message, ctx);
		deps.pi.sendMessage(message, wakes ? { deliverAs: "steer", triggerTurn: true } : { triggerTurn: false });
		letter.dueAtRun = deps.runs() + (wakes ? 1 : 0);
	}

	/**
	 * A letter the session holds: in a session without a file it is never
	 * recorded on disk, so stop checking it and delete it, as a recorded letter
	 * is deleted. The session cannot be resumed, so the file has no further use,
	 * and the sender's in-flight limit counts it as unread while it exists.
	 */
	function heldLetter(id: string, ctx: ExtensionContext): void {
		if (ctx.sessionManager.getSessionFile() !== undefined) return;
		deleteClaimedLetter(shown.get(id)?.path ?? "");
		shown.delete(id);
	}

	function acknowledge(ctx: ExtensionContext, transcript: string | undefined): void {
		if (shown.size === 0) return;

		if (transcript) {
			for (const id of scanner.scan(transcript, new Set(shown.keys()))) {
				deleteClaimedLetter(shown.get(id)?.path ?? "");
				shown.delete(id);
			}
		}

		releaseHeld(ctx);
	}

	function releaseHeld(ctx: ExtensionContext): void {
		if (ctx.sessionManager.getSessionFile() !== undefined || shown.size === 0) return;
		const inSession = held(ctx);

		for (const id of shown.keys()) if (inSession.has(id)) heldLetter(id, ctx);
	}

	/** The letters of `place` due by now that the session does not hold; a held one in a session without a file stops being checked. */
	function missingDue(ctx: ExtensionContext, place: RecoveryPlace): ShownLetter[] {
		const settledRun = deps.runs();
		const due = [...shown].filter(([, letter]) => letter.inbox === place.inbox && letter.dueAtRun <= settledRun);

		if (due.length === 0) return [];
		const inSession = held(ctx);
		const missing: ShownLetter[] = [];

		for (const [id, letter] of due) {
			if (inSession.has(id)) heldLetter(id, ctx);
			else missing.push(letter);
		}

		return missing;
	}

	return {
		track(inbox, claimed, message, startsRun) {
			shown.set(claimed.id, { inbox, path: claimed.path, message, dueAtRun: deps.runs() + (startsRun ? 1 : 0) });
		},
		acknowledge,
		releaseHeld,
		unheld(inbox) {
			const bytes = new Map<string, number>();

			for (const [id, letter] of shown) {
				if (letter.inbox === inbox && letter.message) bytes.set(id, renderedBytes(letter.message.content));
			}

			return bytes;
		},
		unreadWake(inbox, heldIds) {
			for (const [id, letter] of shown) {
				if (letter.inbox !== inbox || !letter.message || heldIds.has(id)) continue;

				if (letter.message.details.kind !== "note") return letter.message.details;
			}

			return undefined;
		},
		settled(ctx, place, aborted) {
			for (const letter of missingDue(ctx, place)) {
				// Outside the TUI an abort keeps Pi's queue: the steer lands in the next run.
				if (aborted && ctx.mode !== "tui") letter.dueAtRun = deps.runs() + 1;
				else if (letter.message) showAgain(letter, letter.message, ctx, aborted);
			}
		},
		reloading(ctx, place) {
			// Outside the TUI Pi's queue keeps a steer across the reload, and the next runtime's settle checks it.
			if (ctx.mode !== "tui") return;

			for (const letter of missingDue(ctx, place)) if (letter.message) showAgain(letter, letter.message, ctx, true);
		},
		recover(ctx, place, rebuild, drop) {
			const untracked = listClaimedLetters(place.inbox).filter((claimed) => !shown.has(claimed.id));

			if (untracked.length === 0) return;
			const inSession = held(ctx);

			for (const claimed of untracked) {
				if (inSession.has(claimed.id)) {
					// Recorded before the crash; only the deletion is left.
					shown.set(claimed.id, { inbox: place.inbox, path: claimed.path, message: undefined, dueAtRun: 0 });
					heldLetter(claimed.id, ctx);
					continue;
				}

				const rebuilt = rebuild(claimed);

				if ("refusal" in rebuilt) {
					drop(claimed, rebuilt.refusal);
					continue;
				}

				if ("declined" in rebuilt) continue;

				const letter = { inbox: place.inbox, path: claimed.path, message: rebuilt.message, dueAtRun: 0 };
				shown.set(claimed.id, letter);
				showAgain(letter, rebuilt.message, ctx, true);
			}

			acknowledge(ctx, place.transcript);
		},
		keepOnly(inbox) {
			for (const [id, letter] of shown) if (letter.inbox !== inbox) shown.delete(id);
		},
	};
}
