import { existsSync } from "node:fs";
import { type JobShell, startJob, type StartJobOptions } from "../../src/jobs/started-jobs.ts";

const BASH = existsSync("/bin/bash") ? "/bin/bash" : "bash";

export type BashJobOptions = Omit<StartJobOptions, "shell">;

export function startBashJob(options: BashJobOptions) {
	const shell: JobShell = { shell: BASH, args: ["-c"], command: options.command, env: process.env };

	return startJob({ ...options, shell });
}
