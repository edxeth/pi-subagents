import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const SGR_RESET = `${String.fromCharCode(27)}[0m`;

// WARNING: a cut drops the SGR resets pi-tui adds at the cut, or a color drawn around the result ends at the ellipsis.
export function cutToCells(text: string, cells: number) {
	return visibleWidth(text) <= cells ? text : truncateToWidth(text, Math.max(1, cells), "…").replaceAll(SGR_RESET, "");
}

// WARNING: a cut of styled text keeps the reset pi-tui adds at the cut, so no color runs on past the ellipsis.
export function cutStyledToCells(text: string, cells: number) {
	return visibleWidth(text) <= cells ? text : truncateToWidth(text, Math.max(1, cells), "…");
}

export function fitWithTail(text: string, tail: string, cells: number) {
	const room = cells - visibleWidth(tail);

	return room < 1 ? cutToCells(tail, cells) : `${cutToCells(text, room)}${tail}`;
}
