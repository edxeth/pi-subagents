import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { subscribeJobOutput, subscribeJobs } from "../../src/jobs/background-jobs.ts";
import type { ProcessTableReader } from "../../src/process/process-table.ts";

const HANG_MS = 120_000;

const POLL_MS = 20;

const PS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

// WARNING: outlives every wait and the test limit of 300 s: a command that ends by itself passes for one that a stop ended.
export const LONG_COMMAND = "sleep 600";

const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

export function jobsReach(condition: () => boolean) {
	return new Promise<void>((resolve, reject) => {
		const stopWaiting = () => {
			realClearTimeout(hang);
			stopJobs();
			stopOutput();
		};

		const check = () => {
			if (!condition()) return;
			stopWaiting();
			resolve();
		};

		const hang = realSetTimeout(() => {
			stopWaiting();
			reject(new Error(`Still waiting for the jobs to reach ${String(condition)} after ${HANG_MS} ms`));
		}, HANG_MS);

		const stopJobs = subscribeJobs(check);
		const stopOutput = subscribeJobOutput(check);

		check();
	});
}

// WARNING: only for what no event tells this process (a file or the end of another process); it runs on the real clock under mock.timers, and its deadline names a hang, never a slow machine.
export async function eventually(condition: () => boolean, what: string) {
	const deadline = performance.now() + HANG_MS;

	while (!condition()) {
		if (performance.now() > deadline) throw new Error(`Still waiting for ${what} after ${HANG_MS} ms`);
		// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
		await new Promise((resolve) => realSetTimeout(resolve, POLL_MS));
	}
}

export function isLive(pid: number) {
	const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

	return stat !== "" && !stat.startsWith("Z");
}

export const psWithoutTimeLimit: ProcessTableReader = async (args) =>
	(
		await promisify(execFile)("ps", [...args], {
			encoding: "utf8",
			maxBuffer: PS_MAX_OUTPUT_BYTES,
			env: { ...process.env, LC_ALL: "C" },
		})
	).stdout;
