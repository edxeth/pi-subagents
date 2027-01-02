import { existsSync } from "node:fs";
import type { JobShell } from "../../src/jobs/job-guard.ts";
import { startJob, type StartJobOptions } from "../../src/jobs/started-jobs.ts";

const BASH = existsSync("/bin/bash") ? "/bin/bash" : "bash";

export type BashJobOptions = Omit<StartJobOptions, "shell"> & { shell?: string };

export function startBashJob(options: BashJobOptions) {
	const shell: JobShell = { shell: options.shell ?? BASH, args: ["-c"], command: options.command, env: process.env };

	return startJob({ ...options, shell });
}
