interface CoordinatorTurnStopSlot {
	requested: boolean;
	turnStops: WeakSet<object>;
}

declare global {
	var piSubagentsCoordinatorTurnStopV1: CoordinatorTurnStopSlot | undefined;
}

const slot = (globalThis.piSubagentsCoordinatorTurnStopV1 ??= { requested: false, turnStops: new WeakSet() });

export function noteCoordinatorTurnStopRequest(requested: boolean) {
	slot.requested = requested;
}

// WARNING: classifies one session_shutdown event once for every extension entry, in any load order: the first handler records it, so a later one still sees a turn stop after pi-subagents consumed the request.
export function isCoordinatorOnlyTurnStop(event: { reason?: string }) {
	if (slot.turnStops.has(event)) return true;

	if (!slot.requested || event.reason) return false;
	slot.turnStops.add(event);

	return true;
}
