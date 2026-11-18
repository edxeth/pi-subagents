/**
 * The parent of a TERM-immune background job that ends its session and exits at once, as Pi's print mode does
 * after the shutdown handlers (`src/runtime/test/background-jobs.test.ts`). Argument: the folder for the job's log
 * and the grandchild's pid file. Prints the grandchild's pid, then "stopped <unproven count>" after the awaited
 * stop, and exits with code 0 without waiting for anything else.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startJob, stopAllJobs } from "../../src/runtime/background-jobs.ts";
import { waitUntil } from "./fixture-kit.ts";

const PID_FILE_WAIT_MS = 5000;

const dir = process.argv[2];

if (!dir) throw new Error("usage: background-jobs-exiting-parent.ts <dir>");

const pidFile = join(dir, "child.pid");

startJob({
	command: "(trap '' TERM; exec sleep 30) & echo $! > child.pid; wait",
	cwd: dir,
	logPathFor: (id) => join(dir, `${id}.log`),
	onEnd: () => {},
});

await waitUntil(() => existsSync(pidFile), "the grandchild's pid file", PID_FILE_WAIT_MS);

console.log(`grandchild ${readFileSync(pidFile, "utf8").trim()}`);

const unproven = await stopAllJobs();

console.log(`stopped ${unproven.length}`);

process.exit(0);
