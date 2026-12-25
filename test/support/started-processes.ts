import { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { existsSync, readFileSync } from "node:fs";
import { hasErrorCode } from "../../src/error-code.ts";
import { stopAllJobs } from "../../src/jobs/background-jobs.ts";

const children = new Set<ChildProcess>();

const otherGroups = new Set<number>();

const groupFiles = new Set<string>();

// WARNING: Node reports every process this one starts here, so the cleanup needs neither the job registry nor the stop under test, and never meets the made-up pid of a fake job.
subscribe("child_process", (message) => {
	if (message instanceof Object && "process" in message && message.process instanceof ChildProcess) {
		children.add(message.process);
	}
});

export function killGroupAtCleanup(pgid: number) {
	otherGroups.add(pgid);
}

export function killGroupNamedIn(file: string) {
	groupFiles.add(file);
}

function killGroup(pgid: number) {
	// WARNING: a pid file read before its writer filled it gives 0, and kill(0) and kill(-1) reach this process's own group and every process.
	if (!(pgid > 1)) return;

	try {
		process.kill(-pgid, "SIGKILL");
	} catch (error) {
		// WARNING: ESRCH: the group is gone, or the child never led one. EPERM: macOS says so for a group of zombies only.
		if (!hasErrorCode(error, "ESRCH", "EPERM")) throw error;
	}
}

export function killStartedGroups() {
	for (const { pid } of children) if (pid !== undefined) killGroup(pid);

	for (const pgid of otherGroups) killGroup(pgid);

	for (const file of groupFiles) if (existsSync(file)) killGroup(Number(readFileSync(file, "utf8")));

	children.clear();
	otherGroups.clear();
	groupFiles.clear();
}

// WARNING: the stop has sent its signals when it returns its promise; the kill does not await it, because a stop under mocked timers may never settle.
export async function endStartedJobs() {
	const stopping = stopAllJobs();

	killStartedGroups();
	await stopping;
}

// WARNING: first, because temp-roots.ts deletes the group files; and once on a signal, because it re-raises that only when its own listener is the last one left.
process.prependListener("exit", killStartedGroups);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.prependOnceListener(signal, killStartedGroups);
