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
