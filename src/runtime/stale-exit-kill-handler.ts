interface StaleExitKillSlot {
	handler?: () => void;
}

declare global {
	var piSubagentsJobExitKillV1: StaleExitKillSlot | undefined;
}

const STALE_ENTRY_FIELDS = ["runningShell", "holdsLiveShell", "killGroupAtProcessExit"] as const;

// WARNING: undoes the process-exit kill of unreleased builds of 2026-12-07, which a Pi process keeps across /reload, and strips the entry fields whose old closures would reinstall it; delete at the first release after this branch merges, since only a process that loaded such a build holds it.
export function removeStaleExitKill(entries: Iterable<object>) {
	const slot = globalThis.piSubagentsJobExitKillV1;

	if (slot?.handler !== undefined) {
		process.off("exit", slot.handler);
		delete slot.handler;
	}

	for (const entry of entries) for (const field of STALE_ENTRY_FIELDS) Reflect.deleteProperty(entry, field);
}
