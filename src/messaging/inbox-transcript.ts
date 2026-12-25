import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { hasErrorCode } from "../error-code.ts";
import { isJsonObject, parseJson } from "../session/session-json.ts";
import { SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";

const READ_CHUNK_BYTES = 1024 * 1024;

const NEWLINE = 0x0a;

interface ScanPosition {
	file: string;
	offset: number;
	partialLine: Buffer;
}

export function letterIdOf({ details }: { details?: unknown }) {
	const letterId = details instanceof Object && "letterId" in details ? details.letterId : undefined;

	return isText(letterId) ? letterId : undefined;
}

function isText(value: unknown): value is string {
	return String(value) === value;
}

function* lettersInSession(entries: readonly SessionEntry[]) {
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== SUBAGENT_MESSAGE_CUSTOM_TYPE) continue;
		const letterId = letterIdOf(entry);

		if (letterId !== undefined) yield { letterId, details: entry.details };
	}
}

export function letterIdsInSession(entries: readonly SessionEntry[]) {
	return new Set(Array.from(lettersInSession(entries), ({ letterId }) => letterId));
}

export function firstReplyFromParent(entries: readonly SessionEntry[], questionId: string) {
	for (const { letterId, details } of lettersInSession(entries)) {
		if (!(details instanceof Object) || !("relation" in details) || !("replyTo" in details)) continue;

		if (details.relation === "parent" && details.replyTo === questionId) return letterId;
	}

	return undefined;
}

function fileSize(sessionFile: string) {
	try {
		return statSync(sessionFile).size;
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return undefined;

		throw error;
	}
}

export function createRecordedLetterScanner() {
	const marker = Buffer.from(SUBAGENT_MESSAGE_CUSTOM_TYPE);
	let position: ScanPosition | undefined;

	function recordedLetterId(line: Buffer) {
		if (!line.includes(marker)) return undefined;
		let entry;

		try {
			entry = parseJson(line.toString("utf8"));
		} catch (error) {
			if (error instanceof SyntaxError) return undefined;

			throw error;
		}

		if (!isJsonObject(entry) || entry.type !== "custom_message") return undefined;

		return entry.customType === SUBAGENT_MESSAGE_CUSTOM_TYPE ? letterIdOf(entry) : undefined;
	}

	return {
		scan(sessionFile: string, letterIds: ReadonlySet<string>) {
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
