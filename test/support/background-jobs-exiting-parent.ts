import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopAllJobs } from "../../src/jobs/background-jobs.ts";
import { startBashJob } from "./bash-jobs.ts";
import { eventually, LONG_COMMAND } from "./job-waits.ts";

const dir = process.argv[2];

if (!dir) throw new Error("usage: background-jobs-exiting-parent.ts <dir>");

const pidFile = join(dir, "child.pid");

const { pid } = startBashJob({
	command: `(trap '' TERM; exec ${LONG_COMMAND}) & echo $! > child.pid; wait`,
	cwd: dir,
	logPathFor: (id) => join(dir, `${id}.log`),
	onEnd: () => {},
});

writeFileSync(join(dir, "group.pid"), String(pid));

await eventually(() => existsSync(pidFile), "the grandchild's pid file");

console.log(`grandchild ${readFileSync(pidFile, "utf8").trim()}`);

const unproven = await stopAllJobs();

console.log(`stopped ${unproven.length}`);

process.exit(0);
