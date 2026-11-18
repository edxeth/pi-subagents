import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Letter } from "../session/inbox.ts";
import { durableTurnEnabled } from "./durable-turn.ts";
import type { ReceiverActivity } from "./receiver-delivery-state.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

export type DrainPhase = "start" | "live" | "cutoff";

export function isOneShot(ctx: ExtensionContext) {
	return ctx.mode === "print" || ctx.mode === "json";
}

export function receiverTurns(ctx: ExtensionContext) {
	if (!isOneShot(ctx)) return "interactive";

	return durableTurnEnabled(ctx.mode) ? "durable-turn" : "one-shot";
}

export function wouldWake(
	kind: Letter["kind"],
	relation: EnvelopeRelation,
	phase: DrainPhase,
	state: "cutoff" | ReceiverActivity,
	current: ExtensionContext,
	stopped: boolean,
) {
	const wakingKind = kind !== "note" || relation === "child";

	return phase === "live" && wakingKind && state === "idle" && !stopped && !isOneShot(current);
}
