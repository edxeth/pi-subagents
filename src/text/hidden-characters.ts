// WARNING: direction marks, overrides and isolates reorder what follows them on screen; the line and paragraph separators break a line where no newline was meant.
export const LAYOUT_CHAR = /[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

export const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const LAYOUT_CHARS = new RegExp(LAYOUT_CHAR.source, "g");

const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, "g");

export function escapeCodeUnit(char: string) {
	if (char === "\r") return "\\r";

	return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

export function escapeLayout(text: string) {
	return text.replace(LAYOUT_CHARS, escapeCodeUnit);
}

export function escapeLoneSurrogates(text: string) {
	return text.replace(LONE_SURROGATES, escapeCodeUnit);
}
