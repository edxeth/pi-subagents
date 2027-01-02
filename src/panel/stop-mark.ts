import { visibleWidth } from "@earendil-works/pi-tui";
import { cutStyledToCells } from "../text/cell-fit.ts";
import type { PanelPalette } from "./panel-palette.ts";

// WARNING: DESIGN.md (Stop mark): ends a row at the panel's right edge; widget-slot.ts finds it by this text.
const STOP_MARK = "[x]";

const STOP_MARK_CELLS = STOP_MARK.length + 1;

const MIN_ROW_CELLS = 8;

function holdsStopMark(width: number) {
	return width >= MIN_ROW_CELLS + STOP_MARK_CELLS;
}

export function cellsBesideStopMark(width: number) {
	return holdsStopMark(width) ? width - STOP_MARK_CELLS : width;
}

// WARNING: the row gives way, never the mark, so a phone-sized terminal keeps it whole.
export function withStopMark(row: string, width: number, palette: Pick<PanelPalette, "secondary">) {
	if (!holdsStopMark(width)) return row;
	const room = cellsBesideStopMark(width);
	const cut = cutStyledToCells(row, room);

	return `${cut}${" ".repeat(room - visibleWidth(cut))} ${palette.secondary(STOP_MARK)}`;
}

// WARNING: the cell on each side counts too, as three cells are a small target for a finger.
export function onStopMark(line: string | undefined, column: number) {
	const at = line?.lastIndexOf(STOP_MARK) ?? -1;

	if (line === undefined || at < 0) return false;
	const start = visibleWidth(line.slice(0, at));

	return column >= start - 1 && column <= start + STOP_MARK.length;
}
