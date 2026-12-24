import { feedEditor, type Sheet } from "./jobs-sheets.ts";

type MoveSheet = Sheet & { kind: "move" };

interface TerminalSize {
	columns: number;
	rows: number;
}

function sizeOf(width: number, terminal: TerminalSize) {
	return `${width}:${terminal.columns}x${terminal.rows}`;
}

// WARNING: review F12: called by each render with whether that frame drew the move sheet's whole limit.
export function recordMoveDisclosure(
	sheet: Sheet | undefined,
	disclosed: boolean,
	width: number,
	terminal: TerminalSize,
) {
	if (sheet?.kind !== "move") return;

	if (disclosed) sheet.limitDrawnAt = sizeOf(width, terminal);
	else delete sheet.limitDrawnAt;
}

// WARNING: review F12: a draft change can push the move sheet's limit out; Enter waits for the render that draws it again.
export function feedSheet(sheet: Sheet, data: string) {
	if (sheet.kind === "move") delete sheet.limitDrawnAt;
	feedEditor(sheet.editor, data);
}

// WARNING: review F12: Enter moves only while the frame shows the whole limit for the draft as it is now, and after a render drew it at this size; a key pressed before that render, or after a resize, moves nothing.
export function moveDisclosureRefusal(
	sheet: MoveSheet,
	shownNow: boolean,
	renderedWidth: number | undefined,
	terminal: TerminalSize,
) {
	if (!shownNow) return "make the terminal taller to read what the move means";

	return renderedWidth !== undefined && sheet.limitDrawnAt === sizeOf(renderedWidth, terminal)
		? undefined
		: "what the move means was not on screen yet; read it, then press Enter";
}
