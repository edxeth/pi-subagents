import { spawnSync } from "node:child_process";
import type { JobEntry } from "./background-jobs.ts";
import { holdsRecordedMember, type LeftoverProcess, signalGroup } from "./background-job-group.ts";
import { PS_IDENTITY_ARGS, readProcessRows } from "./process-identity-rows.ts";

interface ExitKillSlot {
	handler?: () => void;
}

declare global {
	var piSubagentsJobExitKillV1: ExitKillSlot | undefined;
}

export type ExitProcessTableReader = () => string | undefined;

const slot = (globalThis.piSubagentsJobExitKillV1 ??= {});

const NO_ENTRIES: JobEntry[] = [];

const EXIT_PS_TIMEOUT_MS = 1000;

const EXIT_PS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function currentEntries() {
	return globalThis.piSubagentsBackgroundJobsV1?.entries.values() ?? NO_ENTRIES;
}

function readProcessTableSync() {
	const result = spawnSync("ps", [...PS_IDENTITY_ARGS], {
		encoding: "utf8",
		timeout: EXIT_PS_TIMEOUT_MS,
		maxBuffer: EXIT_PS_MAX_OUTPUT_BYTES,
		windowsHide: true,
	});

	return result.error === undefined && result.status === 0 ? result.stdout : undefined;
}

// WARNING: the proof is the shell listed by `ps` in its group with its recorded birth; nothing reaps it before the signal, as this handler runs no event loop. Node's null exitCode proves nothing: libuv reaps every exited child before it reports any.
export function killProvenShellGroups(readProcessTable: ExitProcessTableReader = readProcessTableSync) {
	const targets: { entry: JobEntry; shell: LeftoverProcess }[] = [];

	for (const entry of currentEntries()) {
		const shell = entry.runningShell?.();

		if (shell !== undefined) targets.push({ entry, shell });
	}

	if (targets.length === 0) return;
	const table = readProcessTable();
	const rows = table === undefined ? undefined : readProcessRows(table);

	if (rows === undefined) {
		console.error(
			`[pi-subagents] ps could not be read at process exit, so background jobs ${targets.map(({ entry }) => entry.job.id).join(", ")} were not killed; their crash records stay for the next session's sweep.`,
		);

		return;
	}

	const now = Date.now();

	for (const { entry, shell } of targets) {
		if (!holdsRecordedMember(rows, shell.pid, [shell], now)) continue;

		try {
			signalGroup(shell.pid, "SIGKILL");
		} catch (error) {
			console.error(
				`[pi-subagents] background job ${entry.job.id} could not be killed at process exit: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

// WARNING: runs inside process.on("exit"): synchronous only; it reads the registry slot at call time, so a handler installed before a /reload sees the current jobs.
function killAtExit() {
	killProvenShellGroups();
}

export function syncProcessExitKill() {
	let needed = false;

	for (const entry of currentEntries()) if (entry.runningShell?.() !== undefined) needed = true;

	if (needed && slot.handler === undefined) {
		slot.handler = killAtExit;
		process.on("exit", slot.handler);
	} else if (!needed && slot.handler !== undefined) {
		process.off("exit", slot.handler);
		delete slot.handler;
	}
}
