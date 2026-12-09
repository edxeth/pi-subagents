import { rmSync } from "node:fs";

const roots = new Set<string>();

export function trackTempRoot(dir: string) {
	roots.add(dir);

	return dir;
}

export function removeTempRoot(dir: string) {
	rmSync(dir, { recursive: true, force: true });
	roots.delete(dir);
}

function removeTempRoots() {
	const failures: unknown[] = [];

	for (const dir of roots) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch (error) {
			failures.push(error);
		}
	}

	roots.clear();

	if (failures.length > 0) throw new AggregateError(failures, "removing the temporary test folders failed");
}

process.on("exit", removeTempRoots);

// WARNING: a signal (node:test stops its file processes with SIGTERM) skips "exit"; a sole listener removes the roots and re-raises.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
	const removeAndRaise = () => {
		if (process.listenerCount(signal) > 1) return;

		process.off(signal, removeAndRaise);

		try {
			removeTempRoots();
		} finally {
			process.kill(process.pid, signal);
		}
	};

	process.on(signal, removeAndRaise);
}
