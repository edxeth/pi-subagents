import { join } from "node:path";
import { writeJobRecord } from "../../src/jobs/background-job-records.ts";
import { startBashJob } from "./bash-jobs.ts";
import { LONG_COMMAND } from "./job-waits.ts";
import { readProcessStart } from "../../src/process/process-table.ts";

const [recordsDir, dir] = process.argv.slice(2);

if (!recordsDir || !dir) throw new Error("usage: background-jobs-crashed-parent.ts <records dir> <dir>");

let recordPath = "";

const owner = { pid: process.pid, startedAt: await readProcessStart(process.pid) };

const job = startBashJob({
	command: LONG_COMMAND,
	cwd: dir,
	logPathFor: (id) => join(dir, `${id}.log`),
	onEnd: () => {},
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

console.log(`job ${job.pid} ${recordPath}`);

setInterval(() => {}, 60_000);
