import type { JobEntry } from "./background-jobs.ts";

interface ExitKillSlot {
	handler?: () => void;
}

declare global {
	var piSubagentsJobExitKillV1: ExitKillSlot | undefined;
}

const slot = (globalThis.piSubagentsJobExitKillV1 ??= {});

const NO_ENTRIES: JobEntry[] = [];

function currentEntries() {
	return globalThis.piSubagentsBackgroundJobsV1?.entries.values() ?? NO_ENTRIES;
}

// WARNING: runs inside process.on("exit"): synchronous only, and it reads the registry slot at call time, so a handler installed before a /reload sees the current jobs.
function killOwnShellGroups() {
	for (const entry of currentEntries()) {
		try {
			entry.killGroupAtProcessExit?.();
		} catch (error) {
			console.error(
				`[pi-subagents] background job ${entry.job.id} could not be killed at process exit: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

export function syncProcessExitKill() {
	let needed = false;

	for (const entry of currentEntries()) if (entry.holdsLiveShell?.() === true) needed = true;

	if (needed && slot.handler === undefined) {
		slot.handler = killOwnShellGroups;
		process.on("exit", slot.handler);
	} else if (!needed && slot.handler !== undefined) {
		process.off("exit", slot.handler);
		delete slot.handler;
	}
}
