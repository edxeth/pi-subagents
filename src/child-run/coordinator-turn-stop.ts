import type { RosterLabel } from "../agents/roster-section.ts";

const LATER_MESSAGE: RosterLabel = "later_message";

interface CoordinatorTurnStopSlot {
	requested: boolean;
	turnStops: WeakSet<object>;
}

declare global {
	var piSubagentsCoordinatorTurnStopV1: CoordinatorTurnStopSlot | undefined;
}

const slot = (globalThis.piSubagentsCoordinatorTurnStopV1 ??= { requested: false, turnStops: new WeakSet() });

const DISABLE_COORDINATOR_ONLY_TURN_ENV = "PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN";

let batchHasBlocking = false;

let batchContinues = false;

function isCoordinatorOnlyTurnDisabled() {
	return process.env[DISABLE_COORDINATOR_ONLY_TURN_ENV] === "1";
}

export function resetSubagentBatchStopRequest() {
	slot.requested = false;
	batchHasBlocking = false;
	batchContinues = false;
}

export function markSubagentBatchBlocking() {
	batchHasBlocking = true;
}

export function isSubagentBatchBlocking() {
	return batchHasBlocking;
}

export function setSubagentBatchContinuation(continues: boolean) {
	batchContinues = continues;

	if (continues) slot.requested = false;
}

export function requestSubagentBatchStop() {
	if (isCoordinatorOnlyTurnDisabled() || batchContinues) return;

	slot.requested = true;
}

export function isSubagentBatchStopRequested() {
	return slot.requested;
}

export function getSubagentBatchStopMetadata() {
	const metadata: { terminate?: true } = slot.requested && !batchHasBlocking ? { terminate: true } : {};

	return metadata;
}

export function getCoordinatorOnlyTurnPrompt() {
	if (isCoordinatorOnlyTurnDisabled()) {
		return `You may continue with non-overlapping work after launching a ${LATER_MESSAGE} subagent; leave the delegated work to the subagent.`;
	}

	return `After a ${LATER_MESSAGE} launch, the runtime may stop after this tool batch so the report can enter this chat.`;
}

// WARNING: classifies one session_shutdown event once for every extension entry, in any load order: the first handler records it, so a later one still sees a turn stop after pi-subagents consumed the request.
export function isCoordinatorOnlyTurnStop(event: { reason?: string }) {
	if (slot.turnStops.has(event)) return true;

	if (!slot.requested || event.reason) return false;
	slot.turnStops.add(event);

	return true;
}
