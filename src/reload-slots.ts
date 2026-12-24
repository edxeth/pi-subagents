export type ReloadSlot = Extract<keyof typeof globalThis, `piSubagents${string}`>;

// WARNING: a module that keeps its slot value in a constant goes on using the old value after this.
export function clearReloadSlot(slot: ReloadSlot) {
	globalThis[slot] = undefined;
}
