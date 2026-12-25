import type { CustomMessageEntryDraft, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ClaimedLetter, deleteClaimedLetter, type Letter, listClaimedLetters } from "./inbox.ts";
import { createRecordedLetterScanner, letterIdsInSession } from "./inbox-transcript.ts";
import { renderedBytes } from "./delivery-window.ts";
import type { EnvelopeRelation } from "./tree/tree-view.ts";

export interface IncomingMessageDetails {
	letterId: string;
	kind: Letter["kind"];
	relation: EnvelopeRelation;
	from: { name: string; agent: string };
	replyTo: string | undefined;
	// WARNING: the kind the receiver delivered the letter as; recovery replays that kind. Absent in messages an older runtime showed, which read as their sent kind.
	deliveredAs?: Letter["kind"];
}

export type IncomingMessage = Omit<CustomMessageEntryDraft, "type"> & {
	content: string;
	details: IncomingMessageDetails;
};

interface ShownLetter {
	inbox: string;
	path: string;
	message: IncomingMessage | undefined;
	dueAtRun: number;
}

export interface RecoverySlot {
	shown?: Map<string, ShownLetter>;
}

interface RecoveryPlace {
	inbox: string;
	transcript: string | undefined;
}

type RebuiltLetter = { message: IncomingMessage } | { refusal: string } | { declined: true };

interface ClaimedLetterRecovery {
	track(inbox: string, claimed: ClaimedLetter, message: IncomingMessage, startsRun: boolean): void;
	acknowledge(ctx: ExtensionContext, transcript: string | undefined): void;
	releaseHeld(ctx: ExtensionContext): void;
	unheld(inbox: string): Map<string, number>;
	unreadWake(inbox: string, held: ReadonlySet<string>): IncomingMessageDetails | undefined;
	settled(ctx: ExtensionContext, place: RecoveryPlace, aborted: boolean): void;
	reloading(ctx: ExtensionContext, place: RecoveryPlace): void;
	recover(
		ctx: ExtensionContext,
		place: RecoveryPlace,
		rebuild: (claimed: ClaimedLetter) => RebuiltLetter,
		drop: (claimed: ClaimedLetter, reason: string) => void,
	): void;
	keepOnly(inbox: string): void;
}

export interface RecoveryDeps {
	pi: Pick<ExtensionAPI, "sendMessage">;
	runs(): number;
	wakes(message: IncomingMessage, ctx: ExtensionContext): boolean;
}

function held(ctx: ExtensionContext) {
	return letterIdsInSession(ctx.sessionManager.getEntries());
}

export function trackClaimedLetters(slot: RecoverySlot, deps: RecoveryDeps) {
	const shown = (slot.shown ??= new Map());
	const scanner = createRecordedLetterScanner();

	function showAgain(letter: ShownLetter, ctx: ExtensionContext, quietly: boolean) {
		const { message } = letter;

		if (!message) return;
		const wakes = !quietly && deps.wakes(message, ctx);
		deps.pi.sendMessage(message, wakes ? { deliverAs: "steer", triggerTurn: true } : { triggerTurn: false });
		letter.dueAtRun = deps.runs() + (wakes ? 1 : 0);
	}

	function forget(id: string) {
		const letter = shown.get(id);

		if (letter) deleteClaimedLetter(letter.path);
		shown.delete(id);
	}

	// WARNING: with a session file only the transcript on disk proves the record; what memory holds can still be lost.
	function heldLetter(id: string, ctx: ExtensionContext) {
		if (ctx.sessionManager.getSessionFile() === undefined) forget(id);
	}

	function acknowledge(ctx: ExtensionContext, transcript: string | undefined) {
		if (shown.size === 0) return;

		if (transcript) {
			for (const id of scanner.scan(transcript, new Set(shown.keys()))) forget(id);
		}

		releaseHeld(ctx);
	}

	function releaseHeld(ctx: ExtensionContext) {
		if (ctx.sessionManager.getSessionFile() !== undefined || shown.size === 0) return;
		const inSession = held(ctx);

		for (const id of shown.keys()) if (inSession.has(id)) heldLetter(id, ctx);
	}

	function missingDue(ctx: ExtensionContext, place: RecoveryPlace) {
		const settledRun = deps.runs();
		const due = [...shown].filter(([, letter]) => letter.inbox === place.inbox && letter.dueAtRun <= settledRun);

		if (due.length === 0) return [] satisfies ShownLetter[];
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
				if (aborted && ctx.mode !== "tui") letter.dueAtRun = deps.runs() + 1;
				else showAgain(letter, ctx, aborted);
			}
		},
		reloading(ctx, place) {
			if (ctx.mode !== "tui") return;

			for (const letter of missingDue(ctx, place)) showAgain(letter, ctx, true);
		},
		recover(ctx, place, rebuild, drop) {
			const untracked = listClaimedLetters(place.inbox).filter((claimed) => !shown.has(claimed.id));

			if (untracked.length === 0) return;
			const inSession = held(ctx);

			for (const claimed of untracked) {
				if (inSession.has(claimed.id)) {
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
				showAgain(letter, ctx, true);
			}

			acknowledge(ctx, place.transcript);
		},
		keepOnly(inbox) {
			for (const [id, letter] of shown) if (letter.inbox !== inbox) shown.delete(id);
		},
	} satisfies ClaimedLetterRecovery;
}
