import { isAscii, isUtf8 } from "node:buffer";
import { isUtf8Continuation } from "../../text/cut-text.ts";
import { isHighSurrogate, isLowSurrogate } from "../../text/document-pages.ts";

export const NEWLINE = 0x0a;

export interface DecodedBytes {
	text: string;
	byteAt: (index: number) => number;
	indexAt: (byte: number) => number;
}

export function charStartAtOrAfter(bytes: Buffer, at: number) {
	let start = at;

	while (start < bytes.length && start - at < 3 && isUtf8Continuation(bytes[start])) start++;

	return start;
}

export function charStartAtOrBefore(bytes: Buffer, at: number) {
	let start = at;

	while (start > 0 && at - start < 3 && isUtf8Continuation(bytes[start])) start--;

	return start;
}

export function textCharStart(text: string, at: number) {
	return isLowSurrogate(text.charCodeAt(at)) ? at + 1 : at;
}

function sequenceLength(lead: number) {
	if (lead >= 0xc2 && lead <= 0xdf) return 2;

	if (lead >= 0xe0 && lead <= 0xef) return 3;

	return lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
}

function secondByteFits(lead: number, second: number) {
	if (lead === 0xe0) return second >= 0xa0;

	if (lead === 0xed) return second <= 0x9f;

	if (lead === 0xf0) return second >= 0x90;

	return lead === 0xf4 ? second <= 0x8f : true;
}

export function unfinishedTail(bytes: Buffer) {
	for (let back = 1; back <= 3 && back <= bytes.length; back++) {
		const lead = bytes[bytes.length - back];

		if (isUtf8Continuation(lead)) continue;
		const length = sequenceLength(lead);

		return length > back && (back < 2 || secondByteFits(lead, bytes[bytes.length - back + 1])) ? back : 0;
	}

	return 0;
}

function validLength(bytes: Buffer, at: number) {
	const lead = bytes[at];
	const length = sequenceLength(lead);

	if (length === 0 || at + length > bytes.length || !secondByteFits(lead, bytes[at + 1])) return 0;

	for (let next = 1; next < length; next++) if (!isUtf8Continuation(bytes[at + next])) return 0;

	return length;
}

function codePointOf(bytes: Buffer, at: number, length: number) {
	const masks = [0, 0, 0x1f, 0x0f, 0x07];
	let code = bytes[at] & masks[length];

	for (let next = 1; next < length; next++) code = (code << 6) | (bytes[at + next] & 0x3f);

	return code;
}

function decodeMixed(bytes: Buffer) {
	const parts: string[] = [];
	const starts: number[] = [];

	for (let at = 0; at < bytes.length;) {
		const byte = bytes[at];

		if (byte < 0x80) {
			parts.push(String.fromCharCode(byte));
			starts.push(at);
			at++;
			continue;
		}

		const length = validLength(bytes, at);
		const char = length === 0 ? "\ufffd" : String.fromCodePoint(codePointOf(bytes, at, length));
		parts.push(char);

		for (let unit = 0; unit < char.length; unit++) starts.push(at);
		at += Math.max(1, length);
	}

	starts.push(bytes.length);

	return { text: parts.join(""), starts: Uint32Array.from(starts) };
}

function utf8Starts(text: string, total: number) {
	const starts = new Uint32Array(text.length + 1);
	let at = 0;

	for (let index = 0; index < text.length; index++) {
		starts[index] = at;
		const code = text.charCodeAt(index);

		if (isHighSurrogate(code) && index + 1 < text.length) {
			starts[index + 1] = at;
			at += 4;
			index++;
		} else at += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
	}

	starts[text.length] = total;

	return starts;
}

function lowerBound(starts: Uint32Array, byte: number) {
	let low = 0;
	let high = starts.length - 1;

	while (low < high) {
		const middle = (low + high) >> 1;

		if (starts[middle] < byte) low = middle + 1;
		else high = middle;
	}

	return low;
}

function mapped(text: string, starts: () => Uint32Array) {
	let table: Uint32Array | undefined;
	const table0 = () => (table ??= starts());

	return {
		text,
		byteAt: (index) => table0()[Math.max(0, Math.min(index, text.length))],
		indexAt: (byte) => lowerBound(table0(), byte),
	} satisfies DecodedBytes;
}

export function decodeBytes(bytes: Buffer) {
	if (isAscii(bytes)) {
		const text = bytes.toString("latin1");

		return { text, byteAt: (index) => index, indexAt: (byte) => byte } satisfies DecodedBytes;
	}

	if (isUtf8(bytes)) {
		const text = bytes.toString("utf8");

		return mapped(text, () => utf8Starts(text, bytes.length));
	}

	const decoded = decodeMixed(bytes);

	return mapped(decoded.text, () => decoded.starts);
}

export function countNewlines(bytes: Buffer, from: number, to: number) {
	let count = 0;

	for (let at = bytes.indexOf(NEWLINE, from); at !== -1 && at < to; at = bytes.indexOf(NEWLINE, at + 1)) count++;

	return count;
}
