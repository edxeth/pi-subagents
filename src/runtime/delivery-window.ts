import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { letterIdsInSession } from "../session/inbox-transcript.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

/**
 * Flow control at the receiver (ADR 0006, "Flow control"). One model request
 * holds at most `DELIVERY_BYTES` of rendered letters plus the last letter that
 * crossed it: the first letter of a window always passes. The window is not
 * reset at an event: Pi's events come in another order on the first turn of a
 * run than on later turns, and another extension's slow handler can run
 * between Pi taking its queued steers and the request (two reset points found
 * in review let a second window into one request). It is computed when the
 * receiver drains (`windowSpent`) from what the next request will hold: the
 * letters the model's context holds after its last answer, and the letters
 * shown that the session does not hold yet (a queued steer, a note Pi appends
 * at the end of the turn, the closing cutoff's drafts, a letter shown again
 * after a crash or an Escape). So the window opens again when the model
 * answers, and never on a poll or a timer, which call the drain continuously.
 * Letters past the window stay pending, in order, for the next window: nothing
 * is dropped for volume, and nothing counts against a task.
 *
 * Pi delivers queued steers one per turn by default (`steeringMode:
 * one-at-a-time`); the window counts every queued steer until the session
 * holds it, so the steer queue stays under one window too.
 *
 * A priority letter passes a full window, pulled with its sender's earlier
 * pending letters so each sender's order holds: the answer to this member's
 * open question (its wait cannot end otherwise), a child's question (the child
 * waits for the answer), and a letter that wakes an idle receiver (an idle
 * receiver has no model answer to open its window). The sender's in-flight
 * limit (`IN_FLIGHT_LETTERS`) bounds such a group.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** Rendered bytes of letters one model request holds: about 2 000 tokens, three maximum letters. */
const DELIVERY_BYTES = 8 * 1024;

/** The UTF-8 bytes of a shown message's content: the text a letter renders to, or its parts. */
export function renderedBytes(content: string | unknown[]): number {
	return Buffer.byteLength(Array.isArray(content) ? JSON.stringify(content) : content, "utf8");
}

/**
 * The letter bytes the next model request holds so far: the `letterType`
 * messages after the last assistant message of the model's context (Pi's
 * projection, with the active branch, compaction and the failed attempts Pi's
 * retry leaves out applied; the raw entries also hold branches navigated away
 * from and failed attempts), plus the shown letters in `unheld` (letter id to
 * rendered bytes) that the session does not hold anywhere yet.
 */
export function windowSpent(
	session: Pick<ExtensionContext["sessionManager"], "buildSessionProjection" | "getEntries">,
	letterType: string,
	unheld: ReadonlyMap<string, number>,
): number {
	let sinceAnswer = 0;

	for (const message of session.buildSessionProjection().messages) {
		if (message.role === "assistant") sinceAnswer = 0;
		else if (message.role === "custom" && message.customType === letterType)
			sinceAnswer += renderedBytes(message.content);
	}

	const held = unheld.size === 0 ? new Set<string>() : letterIdsInSession(session.getEntries(), letterType);
	let queued = 0;

	for (const [id, bytes] of unheld) if (!held.has(id)) queued += bytes;

	return sinceAnswer + queued;
}

/** Whether a letter passes a full window; `wakes` says whether showing it starts a turn in an idle receiver. */
export function isPriorityLetter(
	kind: string,
	relation: EnvelopeRelation,
	answersOpenQuestion: boolean,
	wakes: boolean,
): boolean {
	return answersOpenQuestion || (kind === "question" && relation === "child") || wakes;
}

/** A pending letter's sender and priority; undefined when it cannot be read now (the drain takes it in a later window). */
export type PendingPeek = { sender: string; priority: boolean } | undefined;

/** What taking a letter did: the rendered bytes it showed (0 when intake dropped it), or "stop" to end the drain. */
export type Taken = number | "stop";

/**
 * One drain under the window, which `spent` bytes already fill: pending
 * letters in order while the window has room; past that, only a priority
 * letter, with its sender's earlier held letters first. `take` stops the
 * drain when the session is busy without a run, or a letter must wait for a
 * later drain.
 */
export function drainUnderWindow(
	pending: readonly string[],
	spent: number,
	peek: (name: string) => PendingPeek,
	take: (name: string) => Taken,
): void {
	const held: Array<{ name: string; sender: string | undefined }> = [];
	let shown = spent;

	const taken = (name: string): boolean => {
		const result = take(name);

		if (result === "stop") return false;
		shown += result;

		return true;
	};

	for (const name of pending) {
		if (shown < DELIVERY_BYTES) {
			if (!taken(name)) return;
			continue;
		}

		const peeked = peek(name);

		if (!peeked?.priority) {
			held.push({ name, sender: peeked?.sender });
			continue;
		}

		for (const earlier of held.filter((letter) => letter.sender === peeked.sender)) {
			held.splice(held.indexOf(earlier), 1);

			if (!taken(earlier.name)) return;
		}

		if (!taken(name)) return;
	}
}
