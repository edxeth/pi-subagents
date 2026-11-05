import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Letter } from "../session/inbox.ts";
import { durableTurnEnabled } from "./durable-turn.ts";
import type { ReceiverTurns } from "./question-intake.ts";
import type { ReceiverActivity } from "./receiver-delivery-state.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

/**
 * When a shown letter starts a turn, and how a session takes turns (ADR 0006,
 * "Delivery by receiver state"): the predicates the receiver
 * (`message-receiver.ts`) applies to every letter it claims.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** When a letter is shown: at session start, while the run goes on, or in the print-mode closing cutoff. */
export type DrainPhase = "start" | "live" | "cutoff";

/** Print and JSON modes run one prompt and exit; nobody can start another turn in them. */
export function isOneShot(ctx: ExtensionContext): boolean {
	return ctx.mode === "print" || ctx.mode === "json";
}

/** How this session takes turns, for a child's question (`question-intake.ts`). */
export function receiverTurns(ctx: ExtensionContext): ReceiverTurns {
	if (!isOneShot(ctx)) return "interactive";

	return durableTurnEnabled(ctx.mode) ? "durable-turn" : "one-shot";
}

/**
 * Whether showing a letter starts a turn: a request, a question, or a note from
 * the receiver's own child that arrives while an interactive receiver is idle
 * and the operator has not just stopped it. A parent waits for its children,
 * so a child's note gets the parent's turn, as it continues a print-mode
 * parent's durable turn (`durable-turn.ts`); a note from anyone else is read
 * at the receiver's next turn.
 */
export function wouldWake(
	kind: Letter["kind"],
	relation: EnvelopeRelation,
	phase: DrainPhase,
	state: "cutoff" | ReceiverActivity,
	current: ExtensionContext,
	stopped: boolean,
): boolean {
	const wakingKind = kind !== "note" || relation === "child";

	return phase === "live" && wakingKind && state === "idle" && !stopped && !isOneShot(current);
}
