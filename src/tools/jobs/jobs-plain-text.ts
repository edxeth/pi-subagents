import { escapeControl } from "../../runtime/document-pages.ts";

const ESC = String.fromCharCode(27);

const BEL = String.fromCharCode(7);

const C1_CSI = String.fromCharCode(0x9b);

// WARNING: whole terminal sequences go before any character is escaped: CSI (7-bit and C1), OSC and DCS/SOS/PM/APC strings, then two-byte escapes.
const SEQUENCES = new RegExp(
	[
		`(?:${ESC}\\[|${C1_CSI})[0-?]*[ -/]*[@-~]`,
		`${ESC}[\\]P^_X][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?`,
		`${ESC}[ -/]*[0-~]`,
	].join("|"),
	"g",
);

// WARNING: direction marks, overrides and isolates reorder what follows them on screen; the line and paragraph separators break a line where no newline was meant.
const BIDI = /[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const TAB = "    ";

function codePoint(char: string) {
	return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

function plain(text: string) {
	return escapeControl(text.replace(SEQUENCES, "").replace(/\t/g, TAB))
		.replace(BIDI, codePoint)
		.replace(LONE_SURROGATE, codePoint);
}

// WARNING: the boundary for a field drawn or sent on one line: no character of the result moves the cursor or styles text.
export function inlinePlain(text: string) {
	return plain(text.replace(/\r?\n/g, "\\n"));
}

// WARNING: the boundary for a field whose intended newlines stay (a command, a note): only LF survives.
export function multilinePlain(text: string) {
	return text
		.replace(/\r+(?=\n|$)/g, "")
		.split("\n")
		.map(plain)
		.join("\n");
}
