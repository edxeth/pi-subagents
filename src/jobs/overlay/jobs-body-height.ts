const BODY_MAX = 30;

const BODY_MIN = 3;

const FRAME_ROWS = 5;

// WARNING: Pi's fullscreen dock cuts the editor slot from its bottom: leave Pi's footer (2 rows), 2 transcript rows and one spare.
const HOST_ROWS = 5;

// WARNING: DESIGN.md "spacing" body-height: sized to its content, capped so the frame, the wrapped hints, Pi's footer and a few transcript rows fit the terminal.
export function bodyCap(terminalRows: number, footerRows: number) {
	return Math.max(BODY_MIN, Math.min(BODY_MAX, terminalRows - FRAME_ROWS - footerRows - HOST_ROWS));
}
