import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startJob } from "../../src/runtime/background-jobs.ts";
import { waitUntil } from "./fixture-kit.ts";

const WAIT_MS = 5000;

const [dir, how] = process.argv.slice(2);

if (!dir || (how !== "exit" && how !== "throw" && how !== "leftover" && how !== "reaped")) {
	throw new Error("usage: background-jobs-exit-without-session-end.ts <dir> exit|throw|leftover|reaped");
}

function pidFileWritten(path: string) {
	return existsSync(path) && readFileSync(path, "utf8").endsWith("\n");
}

// WARNING: both shells exit while the event loop is blocked, so libuv reaps both before the first JS exit event, in which the second still reads exitCode null.
if (how === "reaped") {
	const pidFiles = [join(dir, "child-0.pid"), join(dir, "child-1.pid")];

	const jobs = pidFiles.map((pidFile) =>
		startJob({
			command: `sleep 30 & echo $! > ${pidFile}; exit 0`,
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			onEnd: () => {},
			processTools: () => {
				console.log(`grandchildren ${pidFiles.map((path) => readFileSync(path, "utf8").trim()).join(" ")}`);
				process.exit(0);
			},
		}),
	);

	const pids = jobs.map((job) => String(job.pid));
	const deadline = Date.now() + WAIT_MS;
	const pause = new Int32Array(new SharedArrayBuffer(4));

	const bothZombies = () => {
		const stats = spawnSync("ps", ["-o", "stat=", "-p", pids.join(",")], { encoding: "utf8" })
			.stdout.trim()
			.split("\n");

		return stats.length === 2 && stats.every((stat) => stat.trim().startsWith("Z"));
	};

	while (!(pidFiles.every(pidFileWritten) && bothZombies())) {
		if (Date.now() > deadline) throw new Error("the two shells did not exit");
		Atomics.wait(pause, 0, 0, 20);
	}
} else {
	const pidFile = join(dir, "child.pid");

	const job = startJob({
		command: how === "leftover" ? "sleep 30 & echo $! > child.pid; exit 0" : "sleep 30 & echo $! > child.pid; wait",
		cwd: dir,
		logPathFor: (id) => join(dir, `${id}.log`),
		onEnd: () => {},
	});

	await waitUntil(() => pidFileWritten(pidFile), "the grandchild's pid file", WAIT_MS);

	if (how === "leftover") await waitUntil(() => job.exitCode !== undefined, "the shell's exit", WAIT_MS);

	console.log(`shell ${job.pid} grandchild ${readFileSync(pidFile, "utf8").trim()}`);

	if (how === "throw") throw new Error("an uncaught error ends this process without a session end");

	process.exit(0);
}
