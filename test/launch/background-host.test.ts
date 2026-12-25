import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { hostname } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { mock } from "node:test";
import { type HostedTerminalCore, sweepOrphanedHostedTerminals } from "../../src/mux/herdr-core-cleanup.ts";
import { HerdrCoreTerminalProcess } from "../../src/mux/herdr-core-process.ts";
import { startBackgroundChild } from "../../src/launch/process/background-child.ts";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/process/background.ts";
import { formatBackgroundHostFallbackNote } from "../../src/child-run/background-host-note.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { signalChildGroup as terminateBackgroundChildProcess } from "../../src/process/process-group-stop.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/launch/process/timeout-wrap-up.ts";
import type { BackgroundChildProcess, RunningSubagent } from "../../src/types.ts";
import {
	assert,
	createTestDir,
	describe,
	herdrCoreCalls,
	it,
	join,
	readFileSync,
	useOnlyExecutingFakeHerdrCore,
	useOnlyFakeHerdrCore,
	waitUntil,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

function useHostedFakes() {
	const dir = createTestDir();
	const terminals = join(dir, "terminals");
	mkdirSync(terminals);
	const logFile = useOnlyExecutingFakeHerdrCore(dir, terminals);

	return { dir, logFile };
}

function captureInvocation(dir: string, exitCode: number) {
	const outFile = join(dir, "captured.json");

	const script = [
		"const fs = require('node:fs');",
		"const stdin = fs.readFileSync(0, 'utf8');",
		"fs.writeFileSync(process.argv[1], JSON.stringify({ stdin, env: process.env, cwd: process.cwd() }));",
		"process.stdout.write('stand-in output\\n');",
		`process.exit(${exitCode});`,
	].join(" ");

	return { outFile, invocation: { command: process.execPath, args: ["-e", script, outFile] } };
}

function readCaptured(outFile: string) {
	const captured: { stdin: string; env: Record<string, string>; cwd: string } = JSON.parse(
		readFileSync(outFile, "utf8"),
	);

	return captured;
}

function countingInvocation(countFile: string) {
	const script =
		"const fs = require('node:fs'); const file = process.argv[1]; fs.writeFileSync(file, String((fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1));";

	return { command: process.execPath, args: ["-e", script, countFile] };
}

async function terminalEnd(dir: string, terminal: string) {
	const exitFile = join(dir, "terminals", `${terminal}.exit`);

	await waitUntil(() => existsSync(exitFile), `terminal ${terminal} to end`, 20_000);

	return readFileSync(exitFile, "utf8").trim();
}

function exitOf(child: BackgroundChildProcess) {
	return new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
		child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => resolve([code, signal]));
	});
}

class HerdrCoreStandInForSpawnedChild extends EventEmitter implements BackgroundChildProcess {
	readonly pid = undefined;

	readonly stdin = null;

	readonly stdout = null;

	readonly stderr = null;

	readonly spawnargs = [];

	readonly exitCode = 0;

	readonly signalCode = null;

	kill() {
		return false;
	}

	ref() {}

	unref() {}
}

function runningWith(child: BackgroundChildProcess) {
	return {
		id: "hosted",
		name: "hosted",
		task: "Task",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile: join(createTestDir(), "hosted.jsonl"),
		childProcess: child,
	} satisfies RunningSubagent;
}

type BackgroundStart = Parameters<typeof startBackgroundChild>;

function startChild(start: BackgroundStart[1], gate?: BackgroundStart[2]) {
	const running: RunningSubagent = runningWith(new HerdrCoreStandInForSpawnedChild());
	const child = startBackgroundChild(running, start, gate);
	child.ref();

	return { child, running };
}

const noSweepInFlight = async () => {
	throw new Error("the hosted start left no sweep in flight to join");
};

const REFUSING_CORE: HostedTerminalCore = {
	listFinished: noSweepInFlight,
	get: noSweepInFlight,
	remove: noSweepInFlight,
	startDetached: noSweepInFlight,
};

void describe("background children in herdr-core terminals", () => {
	void it("runs the child in a terminal of its own under the parent's, with the launch environment and no input", async () => {
		const { dir, logFile } = useHostedFakes();
		const { outFile, invocation } = captureInvocation(dir, 3);
		process.env.PI_SUBAGENT_HOST_TEST_PARENT = "from-parent";
		process.env.PI_SUBAGENT_HOST_TEST_DENIED = "secret";

		try {
			const { child, running } = startChild({
				name: "(worker) Background task",
				invocation,
				cwd: dir,
				envOverrides: { PI_SUBAGENT_NAME: "worker" },
				denyPatterns: ["PI_SUBAGENT_HOST_TEST_DENIED"],
				parentClosePolicy: "terminate",
			});

			assert.equal(running.hostedTerminal, "t7");
			const [code] = await exitOf(child);

			assert.equal(code, 3);
			const run = herdrCoreCalls(logFile).find((line) => line.startsWith("run ")) ?? "";
			assert.match(
				run,
				new RegExp(
					`^run --bg --json --no-notify --parent t1 --name pi-worker-background-task-[0-9a-f]{6} --label pi-subagents\\.child\\.v1=1 --label pi-subagents\\.background\\.v1=1 --label pi-subagents\\.owner\\.v1=${process.pid}@${hostname().replace(/[.]/g, "\\.")} --cwd \\S+ -- `,
				),
			);
			assert.match(run, /run-child\.mjs /);
			assert.equal(child.spawnargs.at(-2)?.endsWith("run-child.mjs"), true);
			const captured = readCaptured(outFile);
			assert.equal(captured.env.HC_TERMINAL_ID, "t7", "its own terminal, not the parent's");
			assert.equal(captured.env.PI_SUBAGENT_NAME, "worker");
			assert.equal(captured.env.PI_SUBAGENT_HOST_TEST_PARENT, "from-parent");
			assert.equal(captured.env.PI_SUBAGENT_HOST_TEST_DENIED, undefined);
			assert.equal(captured.stdin, "");
			assert.match(running.stdoutTail ?? "", /stand-in output/);
			assert.ok(herdrCoreCalls(logFile).includes("rm t7"), "the finished terminal is removed");
		} finally {
			delete process.env.PI_SUBAGENT_HOST_TEST_PARENT;
			delete process.env.PI_SUBAGENT_HOST_TEST_DENIED;
		}
	});

	void it("pipes a resumed run's prompt to the child", async () => {
		const { dir } = useHostedFakes();
		const { outFile, invocation } = captureInvocation(dir, 0);

		const { child, running } = startChild({
			name: "resumed",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
			stdinText: "Follow-up task\n",
		});

		assert.equal(running.hostedTerminal, "t7");
		await exitOf(child);
		assert.equal(readCaptured(outFile).stdin, "Follow-up task\n");
	});

	void it("sweeps the terminals that gone owners left behind after each hosted start", async () => {
		const { dir, logFile } = useHostedFakes();
		const { invocation } = captureInvocation(dir, 0);

		const { child, running } = startChild({
			name: "sweeping child",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
		});

		assert.equal(running.hostedTerminal, "t7");
		const exited = exitOf(child);
		await sweepOrphanedHostedTerminals(REFUSING_CORE);
		assert.ok(herdrCoreCalls(logFile).includes("ls --all --json --label pi-subagents.background.v1=1"));
		await exited;
	});

	void it("lets a continue child outlive the parent's terminal", async () => {
		const { dir, logFile } = useHostedFakes();
		const { invocation } = captureInvocation(dir, 0);

		const { child, running } = startChild({
			name: "kept",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "continue",
		});

		assert.equal(running.hostedTerminal, "t7");
		await exitOf(child);
		assert.match(herdrCoreCalls(logFile).find((line) => line.startsWith("run ")) ?? "", / --outlive-parent /);
	});

	void it("delivers a signal to the terminal program's group to the child exactly once", async () => {
		const { dir } = useHostedFakes();
		const countFile = join(dir, "count.txt");
		const readyFile = join(dir, "ready");

		const script =
			"const fs = require('node:fs'); let n = 0; process.on('SIGTERM', () => { if (++n === 1) setTimeout(() => { fs.writeFileSync(process.argv[1], String(n)); process.exit(143); }, 300); }); fs.writeFileSync(process.argv[2], ''); setInterval(() => {}, 1000);";

		const { child, running } = startChild({
			name: "stopped",
			invocation: { command: process.execPath, args: ["-e", script, countFile, readyFile] },
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
		});

		assert.equal(running.hostedTerminal, "t7");
		const exited = exitOf(child);

		await waitUntil(() => existsSync(readyFile), "the stand-in to install its handler", 10_000);

		terminateBackgroundChildProcess(running, "SIGTERM");
		await exited;

		assert.equal(readFileSync(countFile, "utf8"), "1");
	});

	void it("falls back to a plain process, closing the terminal, when the terminal cannot be tracked", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		const { outFile, invocation } = captureInvocation(dir, 0);

		const { child, running } = startChild({
			name: "untracked",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
		});

		assert.equal(running.hostedTerminal, undefined);
		assert.equal(running.backgroundHostFallback, "herdr-core terminal t7 reports no program pid");
		await exitOf(child);
		assert.ok(existsSync(outFile), "the plain process ran");
		const calls = herdrCoreCalls(logFile);
		assert.deepEqual(calls.slice(-2), ["kill t7", "rm t7"]);
		const capsule = /run-child\.mjs (\S+)$/.exec(calls.find((line) => line.startsWith("run ")) ?? "")?.[1];
		assert.ok(capsule);
		assert.equal(existsSync(capsule), false, "the capsule is disposed");
	});

	void it("never starts the child in a terminal it cannot track, even when that terminal cannot be closed", async () => {
		const { dir, logFile } = useHostedFakes();
		process.env.FAKE_HC_GET_NO_PID = "1";
		process.env.FAKE_HC_KILL_FAIL = "1";
		process.env.FAKE_HC_GET_DELAY_MS = "1000";
		const countFile = join(dir, "runs");

		const { child, running } = startChild(
			{
				name: "untracked",
				invocation: countingInvocation(countFile),
				cwd: dir,
				envOverrides: {},
				denyPatterns: [],
				parentClosePolicy: "terminate",
			},
			{ timeoutMs: 3000 },
		);

		const exited = exitOf(child);
		assert.equal(running.backgroundHostFallback, "herdr-core terminal t7 reports no program pid");
		assert.ok(herdrCoreCalls(logFile).includes("kill t7"), "the untracked terminal is asked to end");
		const launcherEnd = await terminalEnd(dir, "t7");
		await exited;
		assert.equal(
			readFileSync(countFile, "utf8"),
			"1",
			"the child never ran there, so the plain start runs it only once",
		);
		assert.equal(launcherEnd, "3", "the launcher gave up at its start gate");
	});

	void it("takes only its terminal's identity from the core's environment, never values deny-env removes", async () => {
		const { dir } = useHostedFakes();
		const { outFile, invocation } = captureInvocation(dir, 0);
		process.env.FAKE_HC_CORE_ENV = JSON.stringify({ HERDR_TEST_SECRET: "from-core", HC_TEST_SECRET: "from-core" });
		process.env.PI_SUBAGENT_HOST_TEST_DENIED = "from-parent";

		try {
			const { child, running } = startChild({
				name: "identity",
				invocation,
				cwd: dir,
				envOverrides: {},
				denyPatterns: ["HERDR_TEST_SECRET", "PI_SUBAGENT_HOST_TEST_DENIED"],
				parentClosePolicy: "terminate",
			});

			assert.equal(running.hostedTerminal, "t7");
			await exitOf(child);
			const captured = readCaptured(outFile).env;
			assert.equal(captured.HC_TERMINAL_ID, "t7");
			assert.equal(captured.TERM_PROGRAM, "ghostty");
			assert.equal(captured.HERDR_TEST_SECRET, undefined);
			assert.equal(captured.HC_TEST_SECRET, undefined);
			assert.equal(captured.PI_SUBAGENT_HOST_TEST_DENIED, undefined);
		} finally {
			delete process.env.PI_SUBAGENT_HOST_TEST_DENIED;
		}
	});

	void it("reports a child its launcher could not start as a failed start, as a spawned child reports it", async () => {
		const { dir } = useHostedFakes();

		const { child, running } = startChild({
			name: "missing",
			invocation: { command: join(dir, "no-such-pi"), args: [] },
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
		});

		assert.equal(running.hostedTerminal, "t7");
		const exited = exitOf(child);
		await assert.rejects(once(child, "spawn"), /the launcher could not start the child: .*ENOENT/);
		await exited;
	});

	void it("tells the parent when a background child runs as a plain process instead of in its terminal", async () => {
		const dir = createTestDir();
		useOnlyFakeHerdrCore(dir);
		const parentSession = join(dir, "parent.jsonl");
		writeFileSync(
			parentSession,
			`${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "", cwd: dir })}\n`,
		);
		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\necho 'plain child ran'\n");

		try {
			const running = await launchBackgroundSubagentWithRuntime(
				{ name: "plain-child", title: "Plain child", task: "Task", agent: "" },
				{
					cwd: dir,
					sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "p", getLeafId: () => null },
				},
				{ getContextWindow: () => undefined },
			);

			assert.equal(running.hostedTerminal, undefined);
			assert.equal(running.backgroundHostFallback, "herdr-core terminal t7 reports no program pid");

			const result = await watchBackgroundSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					terminateBackgroundChildProcess,
				},
				new AbortController().signal,
			);

			assert.equal(result.backgroundHostFallback, running.backgroundHostFallback);
			assert.match(
				formatBackgroundHostFallbackNote(result),
				/^\n\nWarning: background sub-agent "plain-child" runs as a plain process, not in a herdr-core terminal: herdr-core terminal t7 reports no program pid\./,
			);
		} finally {
			if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
		}
	});

	void it("hosts nothing outside a herdr-core terminal, even with herdr-core on PATH", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		delete process.env.HC_TERMINAL_ID;
		const { invocation } = captureInvocation(dir, 0);

		const { child, running } = startChild({
			name: "plain",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
		});

		assert.equal(running.hostedTerminal, undefined);
		assert.equal(running.backgroundHostFallback, undefined);
		await exitOf(child);
		assert.equal(existsSync(logFile), false, "no herdr-core call is made");
	});

	void it("launches a background subagent in a terminal and reports its result through the watcher", async () => {
		const { dir, logFile } = useHostedFakes();
		const parentSession = join(dir, "parent.jsonl");
		writeFileSync(
			parentSession,
			`${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "", cwd: dir })}\n`,
		);
		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"fake-pi",
			"#!/bin/sh\necho 'hosted child ran'\nexit 0\n",
		);

		try {
			const running = await launchBackgroundSubagentWithRuntime(
				{ name: "hosted-child", title: "Hosted child", task: "Task", agent: "" },
				{
					cwd: dir,
					sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "p", getLeafId: () => null },
				},
				{ getContextWindow: () => undefined },
			);

			assert.equal(running.hostedTerminal, "t7");
			assert.equal(running.backgroundHostFallback, undefined);

			const result = await watchBackgroundSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					terminateBackgroundChildProcess,
				},
				new AbortController().signal,
			);

			assert.equal(result.exitCode, 0);
			assert.match(running.stdoutTail ?? "", /hosted child ran/);
			assert.equal(running.stderrTail, running.stdoutTail, "the terminal's merged output stands for both tails");
			assert.ok(herdrCoreCalls(logFile).includes("rm t7"));
		} finally {
			if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
		}
	});
	void it("runs a timeout wrap-up's report-only run in a terminal of its own, with its prompt as input", async () => {
		const { dir, logFile } = useHostedFakes();
		const captured = join(dir, "wrap-up-stdin.txt");
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"fake-pi",
			`#!/bin/sh\ncat > ${JSON.stringify(captured)}\necho 'report written'\n`,
		);
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: "", cwd: dir })}\n`,
		);

		const running: RunningSubagent = {
			...runningWith(new HerdrCoreStandInForSpawnedChild()),
			id: "wrap-child",
			name: "wrap-child",
			sessionFile,
			timeoutBudget: { timeoutSeconds: 10 },
			timeoutWrapUp: { kind: "timeout", seconds: 10, threshold: 80 },
			launchMetadata: {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "wrap-child",
				mode: "background",
				sessionMode: "standalone",
				autoExit: false,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				cwd: dir,
			},
		};

		try {
			await restartSubagentForTimeoutWrapUp(running);

			assert.equal(running.hostedTerminal, "t7");
			assert.ok(running.childProcess);
			const [code] = await exitOf(running.childProcess);

			assert.equal(code, 0);
			assert.match(readFileSync(captured, "utf8"), /\S/);
			assert.match(running.stdoutTail ?? "", /report written/);
			assert.match(
				herdrCoreCalls(logFile).find((line) => line.startsWith("run ")) ?? "",
				/^run --bg --json --no-notify --parent t1 /,
			);
		} finally {
			if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
		}
	});
	void it("counts a start once its gate's ready file is gone, even when the rename reported an error", async () => {
		const { dir } = useHostedFakes();
		const countFile = join(dir, "runs");

		const rename = mock.fn((from: string, to: string) => {
			renameSync(from, to);
			throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
		});

		const { child, running } = startChild(
			{
				name: "published",
				invocation: countingInvocation(countFile),
				cwd: dir,
				envOverrides: {},
				denyPatterns: [],
				parentClosePolicy: "terminate",
			},
			{ rename },
		);

		assert.equal(rename.mock.callCount(), 1);
		assert.equal(running.hostedTerminal, "t7");
		await exitOf(child);
		assert.equal(readFileSync(countFile, "utf8"), "1");
	});

	void it("falls back to a plain process that alone runs the child when the gate's rename fails and its ready file stays", async () => {
		const { dir } = useHostedFakes();
		const countFile = join(dir, "runs");

		const rename = mock.fn(() => {
			throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
		});

		const { child, running } = startChild(
			{
				name: "shut",
				invocation: countingInvocation(countFile),
				cwd: dir,
				envOverrides: {},
				denyPatterns: [],
				parentClosePolicy: "terminate",
			},
			{ rename },
		);

		assert.equal(rename.mock.callCount(), 1);
		const exited = exitOf(child);
		assert.equal(running.backgroundHostFallback, "EIO: i/o error, rename");
		await terminalEnd(dir, "t7");
		await exited;
		assert.equal(readFileSync(countFile, "utf8"), "1", "the shut gate never let the child run in the terminal");
	});

	void it("reports a hosted child stopped before its launcher reported the start as cancelled", async () => {
		const { dir } = useHostedFakes();

		const run = JSON.parse(
			execFileSync("herdr-core", ["run", "--bg", "--json", "--parent", "t1", "--name", "early", "--", "sleep", "30"], {
				encoding: "utf8",
			}),
		);

		const pid = JSON.parse(execFileSync("herdr-core", ["get", run.address, "--json"], { encoding: "utf8" })).pid;
		const folder = mkdtempSync(join(dir, "markers-"));
		const markers = { folder, spawnedFile: join(folder, "spawned"), spawnFailedFile: join(folder, "spawn-failed") };
		const child = new HerdrCoreTerminalProcess(run.address, pid, ["sleep", "30"], markers, 5000, () => {});
		const controller = new AbortController();

		const watching = watchBackgroundSubagentWithRuntime(
			{ ...runningWith(child), hostedTerminal: run.address },
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess,
			},
			controller.signal,
		);

		controller.abort();
		const result = await watching;

		assert.equal(result.error, "cancelled");
	});
});
