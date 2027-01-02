import { multilinePlain } from "./plain-text.ts";

// WARNING: the note is quoted and closed with a period, so it never runs into the fixed sentence after it.
export function quotedOperatorNote(note: string | undefined) {
	return note === undefined ? "" : ` Operator's note: "${multilinePlain(note)}".`;
}
