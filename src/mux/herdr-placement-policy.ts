export const HERDR_PLACEMENT_POLICIES = ["auto", "tab", "same-tab", "grouped"] as const;

export type HerdrPlacementPolicy = (typeof HERDR_PLACEMENT_POLICIES)[number];

const DEFAULT_MIN_COLUMNS = 50;

const DEFAULT_MIN_ROWS = 12;

const PLACEMENT_ENV = "PI_SUBAGENT_HERDR_PLACEMENT";

const MIN_COLUMNS_ENV = "PI_SUBAGENT_HERDR_MIN_COLUMNS";

const MIN_ROWS_ENV = "PI_SUBAGENT_HERDR_MIN_ROWS";

export function herdrPlacementSetting(env: Readonly<Record<string, string | undefined>> = process.env) {
	return env[PLACEMENT_ENV];
}

export function resolveHerdrPlacementPolicy(value = herdrPlacementSetting()) {
	const requested = value?.trim().toLowerCase() || "auto";
	const policy = HERDR_PLACEMENT_POLICIES.find((candidate) => candidate === requested);

	if (policy) return policy;

	throw new Error(`Invalid ${PLACEMENT_ENV} value "${value}". Expected auto, tab, same-tab, or grouped.`);
}

function positiveInteger(name: string, fallback: number) {
	const value = Number(process.env[name]);

	return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function canHalvePane(size: { cols: number; rows: number }) {
	const columns = positiveInteger(MIN_COLUMNS_ENV, DEFAULT_MIN_COLUMNS);
	const rows = positiveInteger(MIN_ROWS_ENV, DEFAULT_MIN_ROWS);
	const first = Math.floor(size.cols / 2);

	return Math.min(first, size.cols - first) >= columns && size.rows >= rows;
}
