import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stopAllJobs } from "../../src/jobs/background-jobs.ts";
import { startBashJob } from "./bash-jobs.ts";
import { eventually } from "./job-waits.ts";

const dir = process.argv[2];

if (!dir) throw new Error("usage: background-jobs-exiting-parent.ts <dir>");

const pidFile = join(dir, "child.pid");

startBashJob({
	command: "(trap '' TERM; exec sleep 30) & echo $! > child.pid; wait",
	cwd: dir,
	logPathFor: (id) => join(dir, `${id}.log`),
	onEnd: () => {},
});

await eventually(() => existsSync(pidFile), "the grandchild's pid file");

console.log(`grandchild ${readFileSync(pidFile, "utf8").trim()}`);

const unproven = await stopAllJobs();

console.log(`stopped ${unproven.length}`);

process.exit(0);
