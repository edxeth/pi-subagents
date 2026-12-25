export interface DocPosition {
	line: number;
	char: number;
}

export interface PageSegment {
	line: number;
	from: number;
	to: number;
}

interface RenderedPage {
	lines: string[];
	bytes: number;
	segments: PageSegment[];
	next?: DocPosition;
}

// oxlint-disable-next-line no-control-regex -- control characters are what it escapes
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

const CUT = "…";

const CUT_BYTES = Buffer.byteLength(CUT);

export function escapeCodeUnit(char: string) {
	if (char === "\r") return "\\r";

	return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

export function escapeControl(text: string) {
	return text.replace(CONTROL_CHARS, escapeCodeUnit);
}

function isHighSurrogate(code: number) {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number) {
	return code >= 0xdc00 && code <= 0xdfff;
}

function escapedBytes(text: string) {
	return Buffer.byteLength(escapeControl(text));
}

function sliceEnd(line: string, from: number, avail: number) {
	let to = Math.min(line.length, from + avail);

	while (to > from) {
		const bytes = escapedBytes(line.slice(from, to));

		if (bytes <= avail) break;
		const shrunk = from + Math.floor(((to - from) * avail) / bytes) - 1;
		to = Math.min(to - 1, Math.max(from, shrunk));
	}

	if (to < line.length && to > from && isHighSurrogate(line.charCodeAt(to - 1))) to--;

	return to;
}

function sliceStart(line: string, avail: number) {
	let from = Math.max(0, line.length - avail);

	while (from < line.length) {
		const bytes = escapedBytes(line.slice(from));

		if (bytes <= avail) break;
		const grown = line.length - Math.floor(((line.length - from) * avail) / bytes) + 1;
		from = Math.max(from + 1, Math.min(line.length, grown));
	}

	if (from > 0 && from < line.length && isLowSurrogate(line.charCodeAt(from))) from++;

	return from;
}

function lineNumberWidth(total: number) {
	return String(Math.max(1, total)).length;
}

export function renderSegment(lines: string[], segment: PageSegment) {
	const line = lines[segment.line] ?? "";
	const number = String(segment.line + 1).padStart(lineNumberWidth(lines.length));
	const head = segment.from > 0 ? CUT : "";
	const tail = segment.to < line.length ? CUT : "";

	return `${number}│ ${head}${escapeControl(line.slice(segment.from, segment.to))}${tail}`;
}

function fixedBytes(lines: string[], char: number) {
	return lineNumberWidth(lines.length) + Buffer.byteLength("│ ") + (char > 0 ? CUT_BYTES : 0) + CUT_BYTES + 1;
}

export function renderFrom(lines: string[], start: DocPosition, budget: number) {
	const page: RenderedPage = { lines: [], bytes: 0, segments: [] };
	let position = start;

	while (position.line < lines.length) {
		const line = lines[position.line];

		if (position.char > 0 && position.char >= line.length) {
			position = { line: position.line + 1, char: 0 };
			continue;
		}

		const avail = budget - page.bytes - fixedBytes(lines, position.char);

		if (avail < 0) break;
		const to = sliceEnd(line, position.char, avail);

		if (to === position.char && line.length > 0) break;
		const segment = { line: position.line, from: position.char, to };
		const text = renderSegment(lines, segment);
		page.lines.push(text);
		page.segments.push(segment);
		page.bytes += Buffer.byteLength(text) + 1;

		if (to < line.length) {
			position = { line: position.line, char: to };
			break;
		}

		position = { line: position.line + 1, char: 0 };
	}

	if (position.line < lines.length) page.next = position;

	return page;
}

function tailPosition(lines: string[], budget: number) {
	let used = 0;

	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index];
		const bytes = escapedBytes(line) + fixedBytes(lines, 0);

		if (used + bytes <= budget) {
			used += bytes;
			continue;
		}

		const avail = budget - used - fixedBytes(lines, 1);

		if (avail <= 0) return { line: index + 1, char: 0 } satisfies DocPosition;
		const from = sliceStart(line, avail);

		return (from >= line.length ? { line: index + 1, char: 0 } : { line: index, char: from }) satisfies DocPosition;
	}

	return { line: 0, char: 0 } satisfies DocPosition;
}

export function comparePositions(left: DocPosition, right: DocPosition) {
	return left.line === right.line ? left.char - right.char : left.line - right.line;
}

interface HeadTailPage {
	head: RenderedPage;
	tail?: RenderedPage;
	cutFrom?: DocPosition;
	cutTo?: DocPosition;
}

export function headAndTail(lines: string[], wholeBytes: number, partBytes: number) {
	const whole = renderFrom(lines, { line: 0, char: 0 }, wholeBytes);

	if (!whole.next) return { head: whole } satisfies HeadTailPage;
	const head = renderFrom(lines, { line: 0, char: 0 }, partBytes);
	const cutTo = tailPosition(lines, partBytes);

	if (!head.next || comparePositions(cutTo, head.next) <= 0)
		return { head: whole, cutFrom: whole.next } satisfies HeadTailPage;
	const tail = renderFrom(lines, cutTo, partBytes * 2);

	return { head, tail, cutFrom: head.next, cutTo } satisfies HeadTailPage;
}
