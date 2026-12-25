import type { Theme } from "@earendil-works/pi-coding-agent";
import { escapeControl } from "../text/document-pages.ts";

const PREFIX = "This pane:";
const SEPARATOR = " · ";
const SEPARATOR_CELLS = 3;
const ELLIPSIS = "…";

// WARNING: a name or role comes from the environment or an agent file: whitespace runs (tabs, newlines) become one space and other control characters show escaped, so the line stays one line, never runs an escape sequence, and its printable ASCII measures exactly.
function shownText(text: string) {
	return escapeControl(text.replace(/\s+/g, " ").trim());
}

// WARNING: the child graph must not load pi-tui (only a hosted child loads it, on first use, in hosted-terminal-status.ts), so a character outside printable ASCII counts two cells, the most pi-tui gives one code point after shownText: the line never overshoots, and a non-ASCII role can drop a few cells early.
function conservativeCells(text: string) {
	let width = 0;

	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		width += code >= 0x20 && code < 0x7f ? 1 : 2;
	}

	return width;
}

function cutToCells(text: string, budget: number) {
	let kept = "";
	let width = 0;

	for (const char of text) {
		const next = width + conservativeCells(char);

		if (next > budget) break;
		kept += char;
		width = next;
	}

	return kept;
}

export function paneIdentityLine(theme: Theme, rawName: string, rawRole: string, width: number) {
	const name = shownText(rawName);
	const role = shownText(rawRole);
	const budget = width - 2;

	if (budget < 1) return "";

	const nameCells = conservativeCells(name);
	const prefixed = conservativeCells(PREFIX) + 1 + nameCells;
	// WARNING: theme.style, not theme.bold: Pi's theme.bold goes through Chalk, which drops the weight when it sees no color support.
	const styledName = theme.style(name, { fg: "text", bold: true });

	if (role && prefixed + SEPARATOR_CELLS + conservativeCells(role) <= budget) {
		return ` ${theme.fg("accent", PREFIX)} ${styledName}${theme.fg("text", `${SEPARATOR}${role}`)}`;
	}

	if (prefixed <= budget) return ` ${theme.fg("accent", PREFIX)} ${styledName}`;

	if (nameCells <= budget) return ` ${styledName}`;

	return ` ${theme.style(`${cutToCells(name, budget - 1)}${ELLIPSIS}`, { fg: "text", bold: true })}`;
}
