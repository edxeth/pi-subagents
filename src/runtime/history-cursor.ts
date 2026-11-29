import { isJsonObject, parseJson, readJsonNumber, readJsonString } from "../session/session-json.ts";
import type { DocPosition } from "./document-pages.ts";

export interface CursorPosition extends DocPosition {
	entry: string;
}

export function encodeCursor(cursor: CursorPosition) {
	return Buffer.from(JSON.stringify({ v: 1, e: cursor.entry, l: cursor.line, c: cursor.char })).toString("base64url");
}

export function decodeCursor(token: string) {
	try {
		const value = parseJson(Buffer.from(token, "base64url").toString("utf8"));

		if (!isJsonObject(value) || value.v !== 1) return undefined;
		const entry = readJsonString(value.e);
		const line = readJsonNumber(value.l);
		const char = readJsonNumber(value.c);

		if (entry === undefined || line === undefined || char === undefined || line < 0 || char < 0) return undefined;

		return { entry, line, char } satisfies CursorPosition | undefined;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}
}
