const CUT = "…";

export function cutChars(text: string, chars: number) {
	return text.length > chars ? `${text.slice(0, chars - 1)}${CUT}` : text;
}

export function isUtf8Continuation(byte: number | undefined) {
	return byte !== undefined && (byte & 0xc0) === 0x80;
}

export function utf8Head(encoded: Buffer, bytes: number) {
	let end = bytes;

	while (end > 0 && isUtf8Continuation(encoded[end])) end--;

	return encoded.toString("utf8", 0, end);
}

export function utf8Tail(encoded: Buffer, bytes: number) {
	let start = encoded.length - bytes;

	while (start < encoded.length && isUtf8Continuation(encoded[start])) start++;

	return encoded.toString("utf8", start);
}

// WARNING: slices the text itself, so a lone surrogate stays as it is; its replacement in the decoded head is one unit long too.
export function headWithinBytes(text: string, bytes: number) {
	const encoded = Buffer.from(text);

	return encoded.length <= bytes ? text : text.slice(0, utf8Head(encoded, bytes).length);
}

export function cutToBytes(text: string, bytes: number) {
	return Buffer.byteLength(text) <= bytes ? text : `${headWithinBytes(text, bytes - Buffer.byteLength(CUT))}${CUT}`;
}
