import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startJob } from "../started-jobs.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { CRASHED_PARENT, crashableParent } from "../../../test/support/crashable-job-parent.ts";
import { eventually, isLive, LONG_COMMAND } from "../../../test/support/job-waits.ts";
import { endStartedJobs } from "../../../test/support/started-processes.ts";

const TWO_CHILDREN = `${LONG_COMMAND} & echo $! > polite.pid; (trap '' TERM; exec ${LONG_COMMAND}) & echo $! > immune.pid`;

function writtenPid(path: string) {
	return existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
}

void describe("the guard of a background job", () => {
	afterEach(async () => {
		await endStartedJobs();
	});

	for (const [what, command, exits] of [
		["what an ended command left behind", `${TWO_CHILDREN}; exit 0`, true],
		["a running command and its children", `${TWO_CHILDREN}; wait`, false],
	] as const) {
		void it(`ends ${what} when Pi is killed, also a process that ignores SIGTERM, while a process that Pi started later lives on`, async (t) => {
			const dir = createTestDir();
			const parent = await crashableParent(t, process.execPath, [CRASHED_PARENT, join(dir, "records"), dir, command]);
			const children = () => [writtenPid(join(dir, "polite.pid")), writtenPid(join(dir, "immune.pid"))];

			await eventually(() => children().every((pid) => pid > 0), "both children");

			if (exits) await parent.reportsLeftovers();
			assert.deepEqual(children().map(isLive), [true, true], "both run while Pi runs");
			assert.equal(isLive(parent.pid), !exits);
			await parent.crash();
			await eventually(() => [parent.pid, ...children()].every((pid) => !isLive(pid)), "the job to end with Pi");
			assert.ok(isLive(parent.bystander), "a process outside the job is not touched");
		});
	}

	for (const shell of [
		{ shell: "/bin/bash", args: ["-c"] },
		{ shell: "/usr/bin/env", args: ["/bin/bash", "-c"] },
	]) {
		void it(`gives the command the environment of a plain spawn of ${shell.shell}, names that no shell can hold included`, async () => {
			const dir = createTestDir();

			const env = {
				...process.env,
				"BASH_FUNC_greet%%": "() {  echo hi\n}",
				"npm_config_//registry.example/:key": "a b",
				SHELLOPTS: "braceexpand:hashall:interactive-comments",
				SHLVL: "3",
				QUOTED: "a\nb ' \" $x",
			};

			const command = "env -0 | sort -z; set -o | grep posix; greet";

			const end = await new Promise<{ logPath: string }>((resolve) => {
				startJob({
					command,
					shell: { ...shell, command, env },
					cwd: dir,
					logPathFor: (id) => join(dir, `${id}.log`),
					onEnd: resolve,
				});
			});

			const plain = spawnSync(shell.shell, [...shell.args, command], { cwd: dir, env, encoding: "utf8" });

			assert.match(plain.stdout, /posix\s+off\nhi\n$/);
			assert.equal(readFileSync(end.logPath, "utf8"), plain.stdout);
		});
	}
});
