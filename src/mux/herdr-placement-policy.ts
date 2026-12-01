const HERDR_PLACEMENT_POLICIES = ["auto", "tab", "same-tab", "grouped"] as const;

export type HerdrPlacementPolicy = (typeof HERDR_PLACEMENT_POLICIES)[number];

const DEFAULT_MIN_COLUMNS = 50;

const DEFAULT_MIN_ROWS = 12;

export function resolveHerdrPlacementPolicy(value = process.env.PI_SUBAGENT_HERDR_PLACEMENT) {
	const requested = value?.trim().toLowerCase() || "auto";
	const policy = HERDR_PLACEMENT_POLICIES.find((candidate) => candidate === requested);

	if (policy) return policy;

	throw new Error(`Invalid PI_SUBAGENT_HERDR_PLACEMENT value "${value}". Expected auto, tab, same-tab, or grouped.`);
}

function positiveInteger(name: string, fallback: number) {
	const value = Number(process.env[name]);

	return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function canHalvePane(size: { cols: number; rows: number }) {
	const columns = positiveInteger("PI_SUBAGENT_HERDR_MIN_COLUMNS", DEFAULT_MIN_COLUMNS);
	const rows = positiveInteger("PI_SUBAGENT_HERDR_MIN_ROWS", DEFAULT_MIN_ROWS);
	const first = Math.floor(size.cols / 2);

	return Math.min(first, size.cols - first) >= columns && size.rows >= rows;
}
