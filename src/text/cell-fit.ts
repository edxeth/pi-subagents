import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const SGR_RESET = `${String.fromCharCode(27)}[0m`;

// WARNING: drops the SGR resets pi-tui adds at a cut, or a color or background drawn around the result ends at the ellipsis.
export function truncateWithoutResets(text: string, cells: number, ellipsis = "…") {
	return truncateToWidth(text, Math.max(0, cells), ellipsis).replaceAll(SGR_RESET, "");
}

export function cutToCells(text: string, cells: number) {
	return visibleWidth(text) <= cells ? text : truncateWithoutResets(text, Math.max(1, cells));
}

// WARNING: a cut of styled text keeps the reset pi-tui adds at the cut, so no color runs on past the ellipsis.
export function cutStyledToCells(text: string, cells: number) {
	return visibleWidth(text) <= cells ? text : truncateToWidth(text, Math.max(1, cells), "…");
}

export function fitWithTail(text: string, tail: string, cells: number) {
	const room = cells - visibleWidth(tail);

	return room < 1 ? cutToCells(tail, cells) : `${cutToCells(text, room)}${tail}`;
}
