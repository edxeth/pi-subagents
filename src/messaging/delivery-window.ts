import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { letterIdsInSession } from "./inbox-transcript.ts";
import { SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import type { EnvelopeRelation } from "./tree/tree-view.ts";

const DELIVERY_BYTES = 8 * 1024;

export function renderedBytes(content: string | unknown[]) {
	return Buffer.byteLength(Array.isArray(content) ? JSON.stringify(content) : content, "utf8");
}

export function windowSpent(
	session: Pick<ExtensionContext["sessionManager"], "buildSessionProjection" | "getEntries">,
	unheld: ReadonlyMap<string, number>,
) {
	let sinceAnswer = 0;

	for (const message of session.buildSessionProjection().messages) {
		if (message.role === "assistant") sinceAnswer = 0;
		else if (message.role === "custom" && message.customType === SUBAGENT_MESSAGE_CUSTOM_TYPE)
			sinceAnswer += renderedBytes(message.content);
	}

	const held = unheld.size === 0 ? new Set<string>() : letterIdsInSession(session.getEntries());
	let queued = 0;

	for (const [id, bytes] of unheld) if (!held.has(id)) queued += bytes;

	return sinceAnswer + queued;
}

export function isPriorityLetter(
	kind: string,
	relation: EnvelopeRelation,
	answersOpenQuestion: boolean,
	wakes: boolean,
) {
	return (
		answersOpenQuestion ||
		(kind === "question" && relation === "child") ||
		kind === "interrupt" ||
		kind === "background" ||
		wakes
	);
}

export type PendingPeek = { sender: string; priority: boolean } | undefined;

export type Taken = number | "stop";

export function drainUnderWindow(
	pending: readonly string[],
	spent: number,
	peek: (name: string) => PendingPeek,
	take: (name: string) => Taken,
) {
	const held: Array<{ name: string; sender: string | undefined }> = [];
	let shown = spent;

	const taken = (name: string) => {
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
