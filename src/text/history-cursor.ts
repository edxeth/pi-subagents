import { isJsonObject, type JsonObject, parseJson, readJsonNumber, readJsonString } from "../session/session-json.ts";
import type { DocPosition } from "./document-pages.ts";

export interface LogCursor {
	offset: number;
	mid: boolean;
	identity: string;
	size: number;
}

export interface CursorPosition extends DocPosition {
	entry: string;
	log?: LogCursor;
}

export function encodeCursor(cursor: CursorPosition) {
	const value: JsonObject = { v: 1, e: cursor.entry, l: cursor.line, c: cursor.char };

	if (cursor.log) {
		value.o = cursor.log.offset;
		value.m = cursor.log.mid ? 1 : 0;
		value.i = cursor.log.identity;
		value.s = cursor.log.size;
	}

	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function isByteCount(value: number | undefined): value is number {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function decodeLog(value: JsonObject) {
	if (value.o === undefined && value.i === undefined) return { kind: "none" } as const;
	const offset = readJsonNumber(value.o);
	const identity = readJsonString(value.i);
	const size = readJsonNumber(value.s);

	if (!isByteCount(offset) || !isByteCount(size) || identity === undefined) return { kind: "bad" } as const;

	return { kind: "ok", log: { offset, mid: value.m === 1, identity, size } satisfies LogCursor } as const;
}

export function decodeCursor(token: string) {
	try {
		const value = parseJson(Buffer.from(token, "base64url").toString("utf8"));

		if (!isJsonObject(value) || value.v !== 1) return undefined;
		const entry = readJsonString(value.e);
		const line = readJsonNumber(value.l);
		const char = readJsonNumber(value.c);
		const log = decodeLog(value);

		if (entry === undefined || line === undefined || char === undefined || line < 0 || char < 0) return undefined;

		if (log.kind === "bad") return undefined;

		return (log.kind === "ok" ? { entry, line, char, log: log.log } : { entry, line, char }) satisfies
			| CursorPosition
			| undefined;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}
}
