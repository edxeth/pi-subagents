import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isJsonObject, parseJson, readJsonString } from "../session/session-json.ts";

const READ_CHUNK_BYTES = 1024 * 1024;

const NEWLINE = 0x0a;

interface ScanPosition {
	file: string;
	offset: number;
	partialLine: Buffer;
}

interface RecordedLetterScanner {
	scan(sessionFile: string, letterIds: ReadonlySet<string>): Set<string>;
	readonly bytesRead: number;
}

export function letterIdsInSession(entries: readonly SessionEntry[], customType: string) {
	const held = new Set<string>();

	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== customType) continue;
		const details = parseJson(JSON.stringify(entry.details ?? null));
		const letterId = isJsonObject(details) ? readJsonString(details.letterId) : undefined;

		if (letterId !== undefined) held.add(letterId);
	}

	return held;
}

function fileSize(sessionFile: string) {
	try {
		return statSync(sessionFile).size;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

export function createRecordedLetterScanner(customType: string) {
	const marker = Buffer.from(customType);
	let position: ScanPosition | undefined;
	let bytesRead = 0;

	function recordedLetterId(line: Buffer) {
		if (!line.includes(marker)) return undefined;
		let entry;

		try {
			entry = parseJson(line.toString("utf8"));
		} catch (error) {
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
	} satisfies RecordedLetterScanner;
}
