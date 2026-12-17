const ESC = String.fromCharCode(27);

const SGR = new RegExp(`^${ESC}\\[([0-9;]*)m`);

interface StyledCell {
	char: string;
	fg: string | undefined;
	bg: string | undefined;
	bold: boolean;
}

// WARNING: reads only SGR codes (reset, bold, the foreground and background colors as "r;g;b" or "index n"); any other escape sequence reads as text.
export function styledCells(line: string) {
	const out: StyledCell[] = [];
	let fg: string | undefined;
	let bg: string | undefined;
	let bold = false;
	let at = 0;

	while (at < line.length) {
		const sgr = SGR.exec(line.slice(at));

		if (sgr) {
			const codes = (sgr[1] ?? "").split(";");

			for (let i = 0; i < codes.length; i++) {
				const code = codes[i] === "" ? "0" : codes[i];

				if (code === "0") [fg, bg, bold] = [undefined, undefined, false];
				else if (code === "1") bold = true;
				else if (code === "22") bold = false;
				else if (code === "39") fg = undefined;
				else if (code === "49") bg = undefined;
				else if (code === "38" || code === "48") {
					const truecolor = codes[i + 1] === "2";
					const color = codes.slice(i + 2, i + (truecolor ? 5 : 3)).join(";");

					if (code === "38") fg = truecolor ? color : `index ${color}`;
					else bg = truecolor ? color : `index ${color}`;
					i += truecolor ? 4 : 2;
				}
			}

			at += sgr[0].length;
			continue;
		}

		const char = String.fromCodePoint(line.codePointAt(at) ?? 0);

		out.push({ char, fg, bg, bold });
		at += char.length;
	}

	return out;
}

export type StyledPart = readonly [text: string, fg: string | undefined, bold?: boolean];

export function cellsOf(parts: readonly StyledPart[], bg?: string) {
	return parts.flatMap(([text, fg, bold = false]) => Array.from(text, (char) => ({ char, fg, bg, bold })));
}

export const truecolorOf = (ansi: string) => /[34]8;2;(\d+;\d+;\d+)m/.exec(ansi)?.[1];
