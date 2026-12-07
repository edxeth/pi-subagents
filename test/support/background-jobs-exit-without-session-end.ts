import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startJob } from "../../src/runtime/background-jobs.ts";
import { waitUntil } from "./fixture-kit.ts";

const WAIT_MS = 5000;

const [dir, how] = process.argv.slice(2);

if (!dir || (how !== "exit" && how !== "throw" && how !== "leftover")) {
	throw new Error("usage: background-jobs-exit-without-session-end.ts <dir> exit|throw|leftover");
}

const pidFile = join(dir, "child.pid");

const job = startJob({
	command: how === "leftover" ? "sleep 30 & echo $! > child.pid; exit 0" : "sleep 30 & echo $! > child.pid; wait",
	cwd: dir,
	logPathFor: (id) => join(dir, `${id}.log`),
	onEnd: () => {},
});

await waitUntil(
	() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"),
	"the grandchild's pid file",
	WAIT_MS,
);

if (how === "leftover") await waitUntil(() => job.exitCode !== undefined, "the shell's exit", WAIT_MS);

console.log(`shell ${job.pid} grandchild ${readFileSync(pidFile, "utf8").trim()}`);

if (how === "throw") throw new Error("an uncaught error ends this process without a session end");

process.exit(0);
