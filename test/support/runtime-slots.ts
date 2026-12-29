import { publishRunningSubagentCount } from "../../src/child-run/nested-lifecycle.ts";
import { getLiveSlotCount, releaseSlots, releaseSpawnWidthSlot } from "../../src/child-run/spawn-width.ts";
import { clearReloadSlot } from "../../src/reload-slots.ts";

const SLOT_RESETS = {
	childLimits: () => clearReloadSlot("piSubagentsChildLimitsV2"),
	foregroundBash: () => clearReloadSlot("piSubagentsForegroundBashV3"),
	messageFamily: () => clearReloadSlot("piSubagentsMessageFamilyV1"),
	messageReceiver() {
		globalThis.piSubagentsMessageReceiverV1?.active?.close();
		clearReloadSlot("piSubagentsMessageReceiverV1");
	},
	openQuestion: () => clearReloadSlot("piSubagentsOpenQuestionV2"),
	// WARNING: src/messaging/parent-delivery.ts holds these objects from its load on: empty them, never replace them.
	parentDelivery() {
		globalThis.piSubagentsParentDeliveryV1?.suspended.clear();
		globalThis.piSubagentsParentDeliveryV1?.held.splice(0);
		globalThis.piSubagentsHeldParentUsageV1?.splice(0);
	},
	parentInbox: () => clearReloadSlot("piSubagentsParentInboxV1"),
	runInterrupt: () => clearReloadSlot("piSubagentsRunInterruptV2"),
	runningSubagentCount: () => publishRunningSubagentCount(() => 0),
	runUsageReport: () => clearReloadSlot("piSubagentsChildRunUsageV2"),
	// WARNING: src/child-run/spawn-width.ts holds the slot counter from its load on: empty it, never replace it.
	spawnWidth() {
		for (const owner of globalThis.piSubagentsSpawnWidthSlotsV1?.owners ?? []) releaseSpawnWidthSlot(owner);
		releaseSlots(getLiveSlotCount());
		clearReloadSlot("piSubagentsSessionSpawnWidthV1");
	},
	topLevelTree: () => clearReloadSlot("piSubagentsTopLevelTreeV1"),
};

export function resetRuntimeSlots(...slots: Array<keyof typeof SLOT_RESETS>) {
	for (const slot of slots) SLOT_RESETS[slot]();
}
