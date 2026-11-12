import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { HerdrCoreTerminalProcess } from "../../src/mux/herdr-core-process.ts";
import {
	assert,
	createTestDir,
	herdrCoreCalls,
	it,
	join,
	useOnlyFakeHerdrCore,
	writeFileSync,
} from "../support/index.ts";

// The handle of a hosted background child's terminal (README "herdr-core children"): once the program ended it keeps
// the terminal's last output and removes the finished terminal, and it never touches a terminal that is not its own.

/** A pid that no process holds any more: a child that already exited and was reaped. */
function endedPid(): number {
	const result = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });

	return Number(result.stdout);
}

const ACKNOWLEDGEMENT_MS = 5000;

/** The order in which the handle reported its start, failure and exit. */
function recordEvents(child: HerdrCoreTerminalProcess): string[] {
	const events: string[] = [];
	child.on("spawn", () => events.push("spawn"));
	child.on("error", (error: Error) => events.push(`error: ${error.message}`));
	child.on("exit", (code: number | null) => events.push(`exit ${code}`));

	return events;
}

function useFinishedTerminal(
	facts: Record<string, string | number | null>,
	startReport: "spawned" | "spawn-failed" | "none" = "spawned",
) {
	const dir = createTestDir();
	const terminals = join(dir, "terminals");
	mkdirSync(terminals);
	const logFile = useOnlyFakeHerdrCore(dir);
	process.env.FAKE_HC_TERMINALS = terminals;
	writeFileSync(join(terminals, "t7.json"), JSON.stringify({ address: "t7", labels: {}, ...facts }));
	const markers = join(dir, "markers");
	mkdirSync(markers);

	// What the launcher reported before it ended; its reports are best effort, so it may have reported nothing.
	if (startReport === "spawned") writeFileSync(join(markers, "spawned"), "1\n");

	if (startReport === "spawn-failed") writeFileSync(join(markers, "spawn-failed"), "spawn ENOENT\n");

	return {
		logFile,
		markers: { folder: markers, spawnedFile: join(markers, "spawned"), spawnFailedFile: join(markers, "spawn-failed") },
	};
}

function exitOf(child: HerdrCoreTerminalProcess): Promise<[number | null, NodeJS.Signals | null]> {
	return new Promise((resolve) => {
		child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => resolve([code, signal]));
	});
}

void it("removes the finished terminal even when its output cannot be read", async () => {
	const pid = endedPid();
	const { logFile, markers } = useFinishedTerminal({ pid, state: "finished", exit_code: 0, signal: null });
	process.env.FAKE_HC_READ_EXIT = "3";
	let tail: string | undefined;

	const child = new HerdrCoreTerminalProcess("t7", pid, ["launcher"], markers, ACKNOWLEDGEMENT_MS, (output: string) => {
		tail = output;
	});

	const [code] = await exitOf(child);

	assert.equal(code, 0);
	assert.equal(tail, undefined, "no output tail");
	assert.ok(herdrCoreCalls(logFile).includes("rm t7"), herdrCoreCalls(logFile).join("\n"));
});

void it("treats an address that now names another program as its own terminal gone, and leaves that terminal alone", async () => {
	const pid = endedPid();
	// hc reports t7 with another program: the terminal this handle watched no longer exists.
	const { logFile, markers } = useFinishedTerminal({ pid: pid + 1, state: "finished", exit_code: 0, signal: null });

	const child = new HerdrCoreTerminalProcess("t7", pid, ["launcher"], markers, ACKNOWLEDGEMENT_MS, () => {
		assert.fail("the other terminal's output is not this child's");
	});

	const [code] = await exitOf(child);

	assert.equal(code, null, "its exit code is unknown");
	const calls = herdrCoreCalls(logFile);
	assert.ok(!calls.some((line) => line.startsWith("read ") || line.startsWith("rm ")), calls.join("\n"));
});

void it("reports a child whose launcher's start report was lost as started, with its real exit", async () => {
	const pid = endedPid();
	const { markers } = useFinishedTerminal({ pid, state: "finished", exit_code: 0, signal: null }, "none");

	const child = new HerdrCoreTerminalProcess("t7", pid, ["launcher"], markers, ACKNOWLEDGEMENT_MS, () => {});
	const events = recordEvents(child);
	await exitOf(child);

	assert.deepEqual(events, ["spawn", "exit 0"], "a lost report is no proof the child never ran");
});

void it("reports a launcher's affirmative failure to start the child as an error, never as a start", async () => {
	const pid = endedPid();
	const { markers } = useFinishedTerminal({ pid, state: "finished", exit_code: 1, signal: null }, "spawn-failed");

	const child = new HerdrCoreTerminalProcess("t7", pid, ["launcher"], markers, ACKNOWLEDGEMENT_MS, () => {});
	const events = recordEvents(child);
	await exitOf(child);

	assert.deepEqual(events, ["error: the launcher could not start the child: spawn ENOENT", "exit 1"]);
});

void it("counts the start as unconfirmed once the acknowledgement time passed, while the child still runs", async () => {
	// A running program whose launcher never reports: a start confirmation must not wait for its exit.
	const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
	assert.ok(sleeper.pid);
	const { markers } = useFinishedTerminal({ pid: sleeper.pid, state: "live", exit_code: null, signal: null }, "none");

	try {
		const child = new HerdrCoreTerminalProcess("t7", sleeper.pid, ["launcher"], markers, 200, () => {});
		const started = Date.now();
		await once(child, "spawn");

		assert.ok(Date.now() - started >= 150, "the report had its acknowledgement time");
		child.stopWatching();
	} finally {
		sleeper.kill("SIGKILL");
	}
});
