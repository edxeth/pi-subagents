import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isJsonObject, parseJson, readJsonString } from "./session-json.ts";

/** How much of the transcript one read takes; a long tail is read in pieces of this size. */
const READ_CHUNK_BYTES = 1024 * 1024;

const NEWLINE = 0x0a;

/** How far one session file has been read: the next byte offset, and a last line its writer has not finished. */
interface ScanPosition {
	file: string;
	offset: number;
	partialLine: Buffer;
}

export interface RecordedLetterScanner {
	/**
	 * The letter ids among `letterIds` that the bytes appended to `sessionFile`
	 * since the previous scan record. A line is read once: a letter recorded
	 * in a line already scanned is not found again, so a caller asks for every
	 * letter it shows before the transcript can record it.
	 */
	scan(sessionFile: string, letterIds: ReadonlySet<string>): Set<string>;
	/** Bytes read from session files so far. */
	readonly bytesRead: number;
}

/**
 * The letter ids that a session holds in memory: its `custom_message`
 * entries of this custom type, read by `details.letterId` as the file scan
 * below reads them. The memory can be ahead of the file: Pi writes a session
 * file only once the session has a user or assistant message, so a letter
 * recorded before that is held but not yet on disk.
 */
export function letterIdsInSession(entries: readonly SessionEntry[], customType: string): Set<string> {
	const held = new Set<string>();

	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== customType) continue;
		// The details as the JSON Pi persists, read like the file scan reads them.
		const details = parseJson(JSON.stringify(entry.details ?? null));
		const letterId = isJsonObject(details) ? readJsonString(details.letterId) : undefined;

		if (letterId !== undefined) held.add(letterId);
	}

	return held;
}

/** The session file's size, or undefined before Pi creates it. */
function fileSize(sessionFile: string): number | undefined {
	try {
		return statSync(sessionFile).size;
	} catch (error) {
		// Pi creates the file with the first assistant message; nothing is recorded before that.
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

/**
 * The letter ids that a receiver's session file records: entries of type
 * `custom_message` with this custom type whose `details.letterId` is one of
 * the ids asked for. A receiver deletes a claimed letter only after this check
 * finds it (ADR 0006, "Delete"): Pi's `message_end` fires before the entry is
 * persisted, and a text match would also count a quote of the id.
 *
 * Pi only appends to a session file, so the scanner remembers how far it has
 * read and reads only the new bytes; a partial last line waits for its end.
 * A file that is shorter than the remembered offset (replaced or truncated),
 * or another file, is read from the start.
 */
export function createRecordedLetterScanner(customType: string): RecordedLetterScanner {
	const marker = Buffer.from(customType);
	let position: ScanPosition | undefined;
	let bytesRead = 0;

	function recordedLetterId(line: Buffer): string | undefined {
		// Only a cheap filter: the structured check below decides.
		if (!line.includes(marker)) return undefined;
		let entry;

		try {
			entry = parseJson(line.toString("utf8"));
		} catch (error) {
			// A line Pi did not finish writing before it crashed.
			if (error instanceof SyntaxError) return undefined;

			throw error;
		}

		if (!isJsonObject(entry) || entry.type !== "custom_message" || entry.customType !== customType) return undefined;

		return isJsonObject(entry.details) ? readJsonString(entry.details.letterId) : undefined;
	}

	return {
		get bytesRead() {
			return bytesRead;
		},
		scan(sessionFile, letterIds) {
			const found = new Set<string>();
			const size = fileSize(sessionFile);

			if (size === undefined) return found;

			if (position?.file !== sessionFile || size < position.offset) {
				position = { file: sessionFile, offset: 0, partialLine: Buffer.alloc(0) };
			}

			if (size === position.offset) return found;
			const descriptor = openSync(sessionFile, "r");

			try {
				while (position.offset < size) {
					const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, size - position.offset));
					const read = readSync(descriptor, chunk, 0, chunk.length, position.offset);

					// The file shrank while it was read; the next scan starts over.
					if (read === 0) break;
					position.offset += read;
					bytesRead += read;
					let text = Buffer.concat([position.partialLine, chunk.subarray(0, read)]);

					for (let end = text.indexOf(NEWLINE); end !== -1; end = text.indexOf(NEWLINE)) {
						const letterId = recordedLetterId(text.subarray(0, end));

						if (letterId !== undefined && letterIds.has(letterId)) found.add(letterId);
						text = text.subarray(end + 1);
					}

					position.partialLine = Buffer.from(text);
				}
			} finally {
				closeSync(descriptor);
			}

			return found;
		},
	};
}
