import { spawn } from "node:child_process";
import { join } from "node:path";
import { writeJobRecord } from "../../src/jobs/background-job-records.ts";
import { startBashJob } from "./bash-jobs.ts";
import { LONG_COMMAND } from "./job-waits.ts";
import { readProcessStart } from "../../src/process/process-table.ts";

const [recordsDir, dir, command = LONG_COMMAND] = process.argv.slice(2);

if (!recordsDir || !dir) throw new Error("usage: background-jobs-crashed-parent.ts <records dir> <dir> [command]");

let recordPath = "";

const owner = { pid: process.pid, startedAt: await readProcessStart(process.pid) };

const job = startBashJob({
	command,
	cwd: dir,
	logPathFor: (id) => join(dir, `${id}.log`),
	onEnd: ({ leftovers }) => console.log(`ended ${leftovers?.kind}`),
	records: {
		write: (started) => {
			if (started.pid === undefined) throw new Error("the job has no process");
			recordPath = writeJobRecord(recordsDir, {
				version: 1,
				sessionId: "crashed-session",
				jobId: started.id,
				command: started.command,
				cwd: dir,
				logPath: started.logPath,
				job: { pid: started.pid, startedAt: started.startedAt },
				owner,
			});

			return recordPath;
		},
		remove: () => {},
	},
});

// WARNING: started after the job and never ended here: a process that got this one's end of the guard's pipe would keep the job alive.
const bystander = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });

console.log(`bystander ${bystander.pid}`);

console.log(`job ${job.pid} ${recordPath}`);

setInterval(() => {}, 60_000);
