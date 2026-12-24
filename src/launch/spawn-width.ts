import { isSubagentChildEnvironment } from "./child-environment.ts";

export const MAX_SPAWN_WIDTH = 16;

const MAX_OPERATOR_SPAWN_WIDTH = 256;
const OPERATOR_SPAWN_WIDTH_ENV = "PI_SUBAGENT_MAX_SPAWN_WIDTH";

interface SpawnWidthSlots {
	live: number;
	owners: Set<{ spawnWidthSlotAcquired?: boolean }>;
}

declare global {
	var piSubagentsSpawnWidthSlotsV1: SpawnWidthSlots | undefined;
}

const slots = (globalThis.piSubagentsSpawnWidthSlotsV1 ??= { live: 0, owners: new Set() });

export type SpawnWidthScope = { kind: "child" } | { kind: "top-level"; operatorCeiling: number };

type SessionSpawnWidth =
	| { topLevel: boolean; limit: number; operatorCanRaise: boolean }
	| { topLevel: true; error: string };

let sessionWidth: SessionSpawnWidth | undefined;

export function resolveSpawnWidth(scope: SpawnWidthScope, lowerings: ReadonlyArray<number | null | undefined>) {
	const ceiling = scope.kind === "child" ? MAX_SPAWN_WIDTH : scope.operatorCeiling;

	return lowerings.reduce<number>(
		(width, lowering) => (lowering === null || lowering === undefined ? width : Math.min(width, lowering)),
		ceiling,
	);
}

function parseConfiguredWidth(raw: string | undefined) {
	if (raw === undefined || !/^\d+$/.test(raw.trim())) return null;
	const parsed = Number(raw.trim());

	return Number.isFinite(parsed) ? parsed : null;
}

function parseOperatorSpawnWidth(raw: string | undefined) {
	if (raw === undefined) return { ok: true, ceiling: MAX_SPAWN_WIDTH } as const;
	const parsed = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;

	if (parsed >= 1 && parsed <= MAX_OPERATOR_SPAWN_WIDTH) return { ok: true, ceiling: parsed } as const;

	return {
		ok: false,
		error: `${OPERATOR_SPAWN_WIDTH_ENV} must be a whole number from 1 to ${MAX_OPERATOR_SPAWN_WIDTH} (got ${JSON.stringify(raw)}). Fix or unset it; no subagent launches or resumes until then.`,
	} as const;
}

function readSessionWidth(env: Record<string, string | undefined>) {
	const isChild = isSubagentChildEnvironment(env);

	const lowering = parseConfiguredWidth(
		isChild && env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE !== undefined
			? env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE
			: env.PI_SUBAGENT_SPAWN_WIDTH,
	);

	if (isChild) {
		return {
			topLevel: false,
			limit: resolveSpawnWidth({ kind: "child" }, [lowering]),
			operatorCanRaise: false,
		} satisfies SessionSpawnWidth;
	}

	const operator = parseOperatorSpawnWidth(env[OPERATOR_SPAWN_WIDTH_ENV]);

	if (!operator.ok) return { topLevel: true, error: operator.error } satisfies SessionSpawnWidth;

	const limit = resolveSpawnWidth({ kind: "top-level", operatorCeiling: operator.ceiling }, [lowering]);

	return {
		topLevel: true,
		limit,
		operatorCanRaise: limit === operator.ceiling && operator.ceiling < MAX_OPERATOR_SPAWN_WIDTH,
	} satisfies SessionSpawnWidth;
}

export function initializeSpawnWidthForSession(env: Record<string, string | undefined> = process.env) {
	sessionWidth = readSessionWidth(env);
}

function currentSessionWidth() {
	sessionWidth ??= readSessionWidth(process.env);

	return sessionWidth;
}

export function getSpawnWidthLimit() {
	const width = currentSessionWidth();

	if ("error" in width) throw new Error(`Error: ${width.error}`);

	return width.limit;
}

export function getSpawnWidthConfigError() {
	const width = currentSessionWidth();

	return "error" in width ? width.error : undefined;
}

export function spawnWidthRefusal(needed: number, limit: number) {
	const needs = `this launch needs ${needed} subagent ${needed === 1 ? "slot" : "slots"}`;

	if (needed > limit) {
		const width = currentSessionWidth();

		const raise =
			"limit" in width && width.operatorCanRaise
				? ` The operator can raise the limit with ${OPERATOR_SPAWN_WIDTH_ENV}.`
				: "";

		return `Error: ${needs}, but the limit is ${limit}. Launch fewer children in one call.${raise}`;
	}

	const free = Math.max(0, limit - slots.live);
	const now = free > 0 ? `Launch at most ${free} now, or wait` : "Wait";

	return (
		`Error: ${needs}, but only ${free} of ${limit} ${free === 1 ? "is" : "are"} free. ` +
		`${now} for a running subagent to report; subagent_kill frees a slot at once. ` +
		"Interactive children with auto-exit: false keep their slot until the pane closes."
	);
}

export function tryAcquireSlots(count: number, limit: number | null) {
	if (count <= 0) return true;

	if (limit !== null && slots.live + count > limit) return false;
	slots.live += count;

	return true;
}

export function releaseSlots(count: number) {
	if (count <= 0) return;
	slots.live = Math.max(0, slots.live - count);
}

export function getLiveSlotCount() {
	return slots.live;
}

export function claimSpawnWidthSlot(owner: { spawnWidthSlotAcquired?: boolean }) {
	owner.spawnWidthSlotAcquired = true;
	slots.owners.add(owner);
}

export function releaseSpawnWidthSlot(owner: { spawnWidthSlotAcquired?: boolean }) {
	if (!slots.owners.delete(owner)) return;
	owner.spawnWidthSlotAcquired = false;
	releaseSlots(1);
}

export function releaseSpawnWidthSlotOnCompletion<T>(owner: { spawnWidthSlotAcquired?: boolean }, promise: Promise<T>) {
	return promise.finally(() => releaseSpawnWidthSlot(owner));
}

export function resetSpawnWidthForTest() {
	for (const owner of slots.owners) owner.spawnWidthSlotAcquired = false;
	slots.owners.clear();
	slots.live = 0;
	sessionWidth = undefined;
}
