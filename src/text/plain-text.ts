import { escapeControl } from "./document-pages.ts";
import { escapeLayout, escapeLoneSurrogates } from "./hidden-characters.ts";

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

const TAB = "    ";

function plain(text: string) {
	return escapeLoneSurrogates(escapeLayout(escapeControl(text.replace(SEQUENCES, "").replace(/\t/g, TAB))));
}

export function untrustedText(text: string) {
	return escapeControl(text.replace(/\r(?=\n)/g, ""));
}

export function inlineText(text: string) {
	return untrustedText(text).replace(/\n/g, "\\n").replace(/\t/g, "\\t");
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
