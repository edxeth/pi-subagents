/**
 * Where an interactive child of a herdr-core parent opens: README "herdr-core children" is the contract. `auto` shares
 * the parent's tab while the pane the app halves keeps the minimum size, `tab` opens each child in a tab of its own,
 * and `same-tab` keeps every child in the parent's tab without a size check.
 */
export type HerdrPlacementPolicy = "auto" | "tab" | "same-tab";

const DEFAULT_MIN_COLUMNS = 50;

const DEFAULT_MIN_ROWS = 12;

export function resolveHerdrPlacementPolicy(value = process.env.PI_SUBAGENT_HERDR_PLACEMENT): HerdrPlacementPolicy {
	const policy = value?.trim().toLowerCase() || "auto";

	if (policy === "auto" || policy === "tab" || policy === "same-tab") return policy;

	throw new Error(`Invalid PI_SUBAGENT_HERDR_PLACEMENT value "${value}". Expected auto, tab, or same-tab.`);
}

function positiveInteger(name: string, fallback: number): number {
	const value = Number(process.env[name]);

	return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Whether splitting a pane of this size in two side by side halves leaves both halves at least
 * PI_SUBAGENT_HERDR_MIN_COLUMNS wide and the pane at least PI_SUBAGENT_HERDR_MIN_ROWS tall.
 */
export function canHalvePane(size: { cols: number; rows: number }): boolean {
	const columns = positiveInteger("PI_SUBAGENT_HERDR_MIN_COLUMNS", DEFAULT_MIN_COLUMNS);
	const rows = positiveInteger("PI_SUBAGENT_HERDR_MIN_ROWS", DEFAULT_MIN_ROWS);
	const first = Math.floor(size.cols / 2);

	return Math.min(first, size.cols - first) >= columns && size.rows >= rows;
}
