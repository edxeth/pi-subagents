declare global {
	var piSubagentsQuietStopV1: { active: boolean } | undefined;
}

// WARNING: shared across /reload: a child kept from before it reports through the earlier module copy, and swarm mode reads this in the new one.
const quietStop = (globalThis.piSubagentsQuietStopV1 ??= { active: false });

// WARNING: "Don't wake" also holds for what would start a turn in the stop's place: swarm mode asks the lead to go on when a run settles with nothing left running. The next run of the agent ends it.
export function noteQuietStop() {
	quietStop.active = true;
}

export function endQuietStop() {
	quietStop.active = false;
}

export function stoppedQuietly() {
	return quietStop.active;
}
