import { type JsonObject, type JsonValue, parseJson } from "../../session/session-json.ts";
import { isPlainObject, plainString } from "../../session/plain-json-checks.ts";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;

const FULL_PARSE_BYTES = 64 * 1024;

const MEMBER_PARSE_BYTES = 1024 * 1024;

const SKIPPED_MEMBERS: ReadonlySet<string> = new Set(["content", "data"]);

const IMAGE_MARK = Buffer.from('"type":"image"');

export interface ScannedLine {
	// WARNING: a tool result over FULL_PARSE_BYTES comes without its message.content, and `exact` is then false.
	entry: JsonObject;
	contentBytes: number;
	images: number;
	exact: boolean;
}

class MalformedLine extends Error {}

function isSpace(byte: number | undefined) {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function skipSpace(buf: Buffer, at: number) {
	let index = at;

	while (isSpace(buf[index])) index++;

	return index;
}

function skipString(buf: Buffer, at: number) {
	let from = at + 1;

	for (;;) {
		const quote = buf.indexOf(QUOTE, from);

		if (quote < 0) throw new MalformedLine("unterminated string");
		let backslashes = 0;

		while (buf[quote - 1 - backslashes] === BACKSLASH) backslashes++;

		if (backslashes % 2 === 0) return quote + 1;
		from = quote + 1;
	}
}

function skipNested(buf: Buffer, at: number) {
	let depth = 0;
	let index = at;

	while (index < buf.length) {
		const byte = buf[index];

		if (byte === QUOTE) {
			index = skipString(buf, index);
			continue;
		}

		if (byte === OPEN_BRACE || byte === OPEN_BRACKET) depth++;
		else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
			depth--;

			if (depth === 0) return index + 1;
		}

		index++;
	}

	throw new MalformedLine("unterminated object");
}

function skipValue(buf: Buffer, at: number) {
	const byte = buf[at];

	if (byte === QUOTE) return skipString(buf, at);

	if (byte === OPEN_BRACE || byte === OPEN_BRACKET) return skipNested(buf, at);
	let index = at;

	while (index < buf.length && buf[index] !== COMMA && buf[index] !== CLOSE_BRACE && buf[index] !== CLOSE_BRACKET) {
		index++;
	}

	return index;
}

interface Member {
	key: string;
	start: number;
	end: number;
}

function objectMembers(buf: Buffer, at: number) {
	const members: Member[] = [];
	let index = skipSpace(buf, at);

	if (buf[index] !== OPEN_BRACE) throw new MalformedLine("not an object");
	index = skipSpace(buf, index + 1);

	if (buf[index] === CLOSE_BRACE) return members;

	for (;;) {
		if (buf[index] !== QUOTE) throw new MalformedLine("no member name");
		const keyEnd = skipString(buf, index);
		const key = plainString(parseJson(buf.toString("utf8", index, keyEnd))) ?? "";
		index = skipSpace(buf, keyEnd);

		if (buf[index] !== COLON) throw new MalformedLine("no colon");
		const start = skipSpace(buf, index + 1);
		const end = skipValue(buf, start);
		members.push({ key, start, end });
		index = skipSpace(buf, end);

		if (buf[index] === CLOSE_BRACE) return members;

		if (buf[index] !== COMMA) throw new MalformedLine("no comma");
		index = skipSpace(buf, index + 1);
	}
}

function countImages(buf: Buffer, start: number, end: number) {
	let count = 0;

	for (let at = buf.indexOf(IMAGE_MARK, start); at >= 0 && at < end; at = buf.indexOf(IMAGE_MARK, at + 1)) count++;

	return count;
}

function memberValues(buf: Buffer, members: Member[]) {
	const values: JsonObject = {};

	for (const member of members) {
		if (SKIPPED_MEMBERS.has(member.key) || member.end - member.start > MEMBER_PARSE_BYTES) continue;
		values[member.key] = parseJson(buf.toString("utf8", member.start, member.end));
	}

	return values;
}

function contentFacts(content: JsonValue | undefined) {
	let bytes = 0;
	let images = 0;
	const blocks = Array.isArray(content) ? content : [content ?? ""];

	for (const block of blocks) {
		const text = plainString(block);

		if (text !== undefined) bytes += Buffer.byteLength(text);
		else if (isPlainObject(block) && block.type === "image") images++;
		else if (isPlainObject(block)) bytes += Buffer.byteLength(plainString(block.text) ?? "");
	}

	return { bytes, images };
}

function scanLarge(buf: Buffer) {
	const members = objectMembers(buf, 0);
	const entry = memberValues(buf, members);
	const message = members.find((member) => member.key === "message");

	if (!message || buf[message.start] !== OPEN_BRACE) return { entry, contentBytes: 0, images: 0, exact: true };
	const messageMembers = objectMembers(buf, message.start);
	const content = messageMembers.find((member) => member.key === "content");
	entry.message = memberValues(buf, messageMembers);

	if (!content) return { entry, contentBytes: 0, images: 0, exact: true };

	return {
		entry,
		contentBytes: content.end - content.start,
		images: countImages(buf, content.start, content.end),
		exact: false,
	} satisfies ScannedLine;
}

function needsContent(entry: JsonObject) {
	const message = isPlainObject(entry.message) ? entry.message : undefined;

	return message !== undefined && message.role !== "toolResult" && message.role !== "system";
}

export function scanSessionLine(buf: Buffer) {
	try {
		if (buf.length > FULL_PARSE_BYTES) {
			const large = scanLarge(buf);

			if (!needsContent(large.entry)) return large;
		}

		const value = parseJson(buf.toString("utf8"));

		if (!isPlainObject(value)) return undefined;
		const message = isPlainObject(value.message) ? value.message : undefined;
		const facts = contentFacts(message?.content);

		return { entry: value, contentBytes: facts.bytes, images: facts.images, exact: true } satisfies ScannedLine;
	} catch (error) {
		if (error instanceof MalformedLine || error instanceof SyntaxError) return undefined;

		throw error;
	}
}
