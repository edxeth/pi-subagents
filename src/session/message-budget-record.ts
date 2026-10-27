import { isJsonObject, type JsonValue, readJsonNumber, readJsonString } from "./session-json.ts";

/** One letter a receiver accepted in its task: enough to count it per sender and to recognize a duplicate. */
export interface AcceptedLetterMark {
	/** The sender's inbox, the identity the receiver counts the pair budget by. */
	sender: string;
	/** A hash of the body and the `reply_to`; the body itself is never stored. */
	fingerprint: string;
	/** The sender's send time, which the duplicate window compares. */
	sentAt: number;
}

/**
 * What a session has spent of its per-task message budgets (ADR 0006,
 * "Budgets"), stored in the `messages` field of the task budget file: as a
 * receiver, and the sideways and long-hop letters it sent. The accepted list
 * never grows past the receiver's letter budget, so it also gives the letter
 * count and the count per sender.
 */
export interface MessageBudgetSpend {
	/** Rendered bytes of the accepted letters, header included. */
	bytes: number;
	/** Turns the accepted letters started in an idle receiver. */
	wakes: number;
	accepted: AcceptedLetterMark[];
	/** Letters this session sent to members that are neither its parent nor its children. */
	sideways: number;
}

export function emptyMessageSpend(): MessageBudgetSpend {
	return { bytes: 0, wakes: 0, accepted: [], sideways: 0 };
}

function isCount(value: number | undefined): value is number {
	return value !== undefined && Number.isInteger(value) && value >= 0;
}

function readMark(value: JsonValue): AcceptedLetterMark | undefined {
	if (!isJsonObject(value)) return undefined;
	const sender = readJsonString(value.sender);
	const fingerprint = readJsonString(value.fingerprint);
	const sentAt = readJsonNumber(value.sentAt);

	if (sender === undefined || fingerprint === undefined || sentAt === undefined) return undefined;

	return { sender, fingerprint, sentAt };
}

/**
 * The message spend stored in a task budget file, or why it cannot be used.
 * A file written before message budgets existed has no field: nothing was
 * spent in its task.
 */
export function readMessageSpend(value: JsonValue | undefined): MessageBudgetSpend | { unreadable: string } {
	if (value === undefined) return emptyMessageSpend();

	if (!isJsonObject(value)) return { unreadable: "field messages is not an object" };
	const bytes = readJsonNumber(value.bytes);
	const wakes = readJsonNumber(value.wakes);

	if (!isCount(bytes) || !isCount(wakes)) return { unreadable: "field messages has no byte or wake count" };
	// A file written before the sideways budget existed sent none in its task.
	const sideways = value.sideways === undefined ? 0 : readJsonNumber(value.sideways);

	if (!isCount(sideways)) return { unreadable: "field messages has a sideways count that is not a count" };

	if (!Array.isArray(value.accepted)) return { unreadable: "field messages has no accepted list" };
	const accepted: AcceptedLetterMark[] = [];

	for (const entry of value.accepted) {
		const mark = readMark(entry);

		if (!mark) return { unreadable: "field messages has an accepted entry without sender, fingerprint and sentAt" };
		accepted.push(mark);
	}

	return { bytes, wakes, accepted, sideways };
}
