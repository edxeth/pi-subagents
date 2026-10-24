export const MAX_SPAWN_WIDTH = 16;

interface SpawnWidthSlots {
	live: number;
	owners: Set<{ spawnWidthSlotAcquired?: boolean }>;
}

declare global {
	/**
	 * Kept across module evaluations like `piSubagentsOutstandingWorkV1`: a
	 * child that keeps running across a parent `/reload` still holds its slot,
	 * and its old watcher releases it in the same count.
	 */
	var piSubagentsSpawnWidthSlotsV1: SpawnWidthSlots | undefined;
}

const slots = (globalThis.piSubagentsSpawnWidthSlotsV1 ??= { live: 0, owners: new Set() });

let configuredWidth: number | null | undefined;

function parseConfiguredWidth(raw: string | undefined): number | null {
	if (raw === undefined || !/^\d+$/.test(raw.trim())) return null;
	const parsed = Number(raw.trim());

	return Number.isFinite(parsed) ? parsed : null;
}

export function getEffectiveSpawnWidthLimit(configured?: number | null): number {
	if (configured === undefined) {
		if (configuredWidth === undefined) initializeSpawnWidthForSession();
		configured = configuredWidth ?? null;
	}

	return Math.min(configured ?? Number.POSITIVE_INFINITY, MAX_SPAWN_WIDTH);
}

export function initializeSpawnWidthForSession(env: Record<string, string | undefined> = process.env): void {
	const raw =
		env.PI_SUBAGENT_AGENT?.trim() && env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE !== undefined
			? env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE
			: env.PI_SUBAGENT_SPAWN_WIDTH;

	configuredWidth = parseConfiguredWidth(raw);
}

export function getSpawnWidthLimit(): number {
	if (configuredWidth === undefined) initializeSpawnWidthForSession();

	return getEffectiveSpawnWidthLimit(configuredWidth ?? null);
}

/**
 * Reserve all requested slots before an async launch begins. The caller must
 * release reservations for children that never become live owners.
 */
export function tryAcquireSlots(count: number, limit: number | null): boolean {
	if (count <= 0) return true;
	const effectiveLimit = limit === null ? null : getEffectiveSpawnWidthLimit(limit);

	if (effectiveLimit !== null && slots.live + count > effectiveLimit) return false;
	slots.live += count;

	return true;
}

export function releaseSlots(count: number): void {
	if (count <= 0) return;
	slots.live = Math.max(0, slots.live - count);
}

export function getLiveSlotCount(): number {
	return slots.live;
}

export function claimSpawnWidthSlot(owner: { spawnWidthSlotAcquired?: boolean }): void {
	owner.spawnWidthSlotAcquired = true;
	slots.owners.add(owner);
}

export function releaseSpawnWidthSlot(owner: { spawnWidthSlotAcquired?: boolean }): void {
	if (!slots.owners.delete(owner)) return;
	owner.spawnWidthSlotAcquired = false;
	releaseSlots(1);
}

export function releaseSpawnWidthSlotOnCompletion<T>(
	owner: { spawnWidthSlotAcquired?: boolean },
	promise: Promise<T>,
): Promise<T> {
	return promise.finally(() => releaseSpawnWidthSlot(owner));
}

export function resetSpawnWidthForTest(): void {
	for (const owner of slots.owners) owner.spawnWidthSlotAcquired = false;
	slots.owners.clear();
	slots.live = 0;
	configuredWidth = undefined;
}
