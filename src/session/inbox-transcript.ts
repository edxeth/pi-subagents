import { readFileSync } from "node:fs";
import { isJsonObject, parseJson, readJsonString } from "./session-json.ts";

/**
 * The letter ids that the session file records: entries of type
 * `custom_message` with this custom type whose `details.letterId` is one of
 * `letterIds`. A receiver deletes a claimed letter only after this check finds
 * it (ADR 0006, "Delete"): Pi's `message_end` fires before the entry is
 * persisted, and a text match would also count a quote of the id.
 */
export function findRecordedLetterIds(
	sessionFile: string,
	customType: string,
	letterIds: ReadonlySet<string>,
): Set<string> {
	const found = new Set<string>();
	let text;

	try {
		text = readFileSync(sessionFile, "utf8");
	} catch (error) {
		// Pi creates the file with the first assistant message; nothing is recorded before that.
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return found;

		throw error;
	}

	for (const line of text.split("\n")) {
		// Only a cheap filter: the structured check below decides.
		if (!line.includes(customType)) continue;
		let entry;

		try {
			entry = parseJson(line);
		} catch (error) {
			// The last line may still be half written by the session writer.
			if (error instanceof SyntaxError) continue;

			throw error;
		}

		if (!isJsonObject(entry) || entry.type !== "custom_message" || entry.customType !== customType) continue;
		const letterId = isJsonObject(entry.details) ? readJsonString(entry.details.letterId) : undefined;

		if (letterId !== undefined && letterIds.has(letterId)) found.add(letterId);
	}

	return found;
}
