export function cutChars(text: string, chars: number) {
	return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}

function isContinuation(byte: number) {
	return (byte & 0xc0) === 0x80;
}

export function utf8Head(encoded: Buffer, bytes: number) {
	let end = bytes;

	while (end > 0 && isContinuation(encoded[end])) end--;

	return encoded.toString("utf8", 0, end);
}

export function utf8Tail(encoded: Buffer, bytes: number) {
	let start = encoded.length - bytes;

	while (start < encoded.length && isContinuation(encoded[start])) start++;

	return encoded.toString("utf8", start);
}
