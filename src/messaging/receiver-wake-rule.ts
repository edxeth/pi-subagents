import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MessageKind } from "./inbox.ts";
import { isPriorityLetter } from "./delivery-window.ts";
import { durableTurnEnabled } from "../child-run/durable-turn.ts";
import type { ReceiverActivity } from "./receiver-delivery-state.ts";
import type { EnvelopeRelation } from "./tree/tree-view.ts";

export type DrainPhase = "start" | "live" | "cutoff";

export function isOneShot(ctx: ExtensionContext) {
	return ctx.mode === "print" || ctx.mode === "json";
}

export function receiverTurns(ctx: ExtensionContext) {
	if (!isOneShot(ctx)) return "interactive";

	return durableTurnEnabled(ctx.mode) ? "durable-turn" : "one-shot";
}

export interface ReceiverWakeState {
	phase: DrainPhase;
	activity: "cutoff" | ReceiverActivity;
	stopped: boolean;
	oneShot: boolean;
	openQuestionId: string | undefined;
	awaitingAnswer: boolean;
}

interface DeliveryDecision {
	deliveredAs: MessageKind;
	answers: boolean;
	wakes: boolean;
	endsWait: boolean;
	priority: boolean;
}

// WARNING: the one wake decision of the receiver: take, the window peek, the start drain and claimed-letter recovery all call it. A replay passes the kind the letter was first delivered as, so recovery never shows a letter as another kind.
export function decideDelivery(
	letter: { kind: MessageKind; replyTo: string | undefined },
	relation: EnvelopeRelation,
	state: ReceiverWakeState,
	firstDeliveredAs?: MessageKind,
) {
	const answers =
		state.openQuestionId !== undefined && relation === "parent" && letter.replyTo === state.openQuestionId;

	const deliveredAs = firstDeliveredAs ?? (answers && letter.kind === "note" ? "request" : letter.kind);
	const wakingKind = deliveredAs !== "note" || relation === "child";
	const wakes = state.phase === "live" && wakingKind && state.activity === "idle" && !state.stopped && !state.oneShot;
	const endsWait = answers || (state.awaitingAnswer && letter.kind !== "note");

	return {
		deliveredAs,
		answers,
		wakes,
		endsWait,
		priority: isPriorityLetter(deliveredAs, relation, endsWait, wakes),
	} satisfies DeliveryDecision;
}
