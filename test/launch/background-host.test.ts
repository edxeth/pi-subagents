import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { hostname } from "node:os";
import fs, { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import { HerdrCoreTerminalProcess } from "../../src/mux/herdr-core-process.ts";
import { startHostedBackgroundChild } from "../../src/launch/background-host.ts";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { formatBackgroundHostFallbackNote } from "../../src/runtime/background-host-note.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import { terminateBackgroundChildProcess } from "../../src/runtime/shutdown.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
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

// Contract: README "herdr-core children". A background child of a herdr-core parent runs in a terminal of its own under
// the parent's terminal: the same pi -p argv, environment and input as a spawned child, its own HC_TERMINAL_ID, and the
// terminal program's process group as the group the runtime signals.

function useHostedFakes() {
	const dir = createTestDir();
	const terminals = join(dir, "terminals");
	mkdirSync(terminals);
	const logFile = useOnlyExecutingFakeHerdrCore(dir, terminals);

	return { dir, logFile };
}

/** A stand-in for pi that records what it was given and exits with \`exitCode\`. */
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

function readCaptured(outFile: string): { stdin: string; env: Record<string, string>; cwd: string } {
	return JSON.parse(readFileSync(outFile, "utf8"));
}

/** A stand-in for pi that counts how often it ran. */
function countingInvocation(countFile: string) {
	const script =
		"const fs = require('node:fs'); const file = process.argv[1]; fs.writeFileSync(file, String((fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1));";

	return { command: process.execPath, args: ["-e", script, countFile] };
}

function exitOf(child: BackgroundChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
	return new Promise((resolve) => {
		child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => resolve([code, signal]));
	});
}

/** The ended generation a wrap-up replaces: a child process that already exited. */
class HerdrCoreStandInForSpawnedChild extends EventEmitter implements BackgroundChildProcess {
	readonly pid = undefined;

	readonly stdin = null;

	readonly stdout = null;

	readonly stderr = null;

	readonly spawnargs = [];

	readonly exitCode = 0;

	readonly signalCode = null;

	kill(): boolean {
		return false;
	}

	ref(): void {}

	unref(): void {}
}

/** The fields of a running background child that the runtime's group termination reads. */
function runningWith(child: BackgroundChildProcess): RunningSubagent {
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
	};
}

void describe("background children in herdr-core terminals", () => {
	void it("runs the child in a terminal of its own under the parent's, with the launch environment and no input", async () => {
		const { dir, logFile } = useHostedFakes();
		const { outFile, invocation } = captureInvocation(dir, 3);
		process.env.PI_SUBAGENT_HOST_TEST_PARENT = "from-parent";
		process.env.PI_SUBAGENT_HOST_TEST_DENIED = "secret";
		let tail = "";

		try {
			const outcome = startHostedBackgroundChild({
				name: "[worker] Background task",
				invocation,
				cwd: dir,
				envOverrides: { PI_SUBAGENT_NAME: "worker" },
				denyPatterns: ["PI_SUBAGENT_HOST_TEST_DENIED"],
				parentClosePolicy: "terminate",
				onOutput: (output) => {
					tail = output;
				},
			});

			assert.equal(outcome?.kind, "hosted");
			assert.ok(outcome?.kind === "hosted");
			assert.equal(outcome.terminal, "t7");
			const [code] = await exitOf(outcome.child);

			assert.equal(code, 3);
			const run = herdrCoreCalls(logFile).find((line) => line.startsWith("run ")) ?? "";
			// No app labels: the app lists the child under its parent without opening a pane. The ownership labels name
			// this process, which collects the terminal's output, as its owner.
			assert.match(
				run,
				new RegExp(
					`^run --bg --json --no-notify --parent t1 --name pi-worker-background-task-[0-9a-f]{6} --label pi-subagents\\.background\\.v1=1 --label pi-subagents\\.owner\\.v1=${process.pid}@${hostname().replace(/[.]/g, "\\.")} --cwd \\S+ -- `,
				),
			);
			assert.match(run, /run-child\.mjs /);
			assert.equal(outcome.child.spawnargs.at(-2)?.endsWith("run-child.mjs"), true);
			const captured = readCaptured(outFile);
			assert.equal(captured.env.HC_TERMINAL_ID, "t7", "its own terminal, not the parent's");
			assert.equal(captured.env.PI_SUBAGENT_NAME, "worker");
			assert.equal(captured.env.PI_SUBAGENT_HOST_TEST_PARENT, "from-parent");
			assert.equal(captured.env.PI_SUBAGENT_HOST_TEST_DENIED, undefined);
			assert.equal(captured.stdin, "");
			assert.match(tail, /stand-in output/);
			assert.ok(herdrCoreCalls(logFile).includes("rm t7"), "the finished terminal is removed");
		} finally {
			delete process.env.PI_SUBAGENT_HOST_TEST_PARENT;
			delete process.env.PI_SUBAGENT_HOST_TEST_DENIED;
		}
	});

	void it("pipes a resumed run's prompt to the child", async () => {
		const { dir } = useHostedFakes();
		const { outFile, invocation } = captureInvocation(dir, 0);

		const outcome = startHostedBackgroundChild({
			name: "resumed",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
			stdinText: "Follow-up task\n",
			onOutput: () => {},
		});

		assert.ok(outcome?.kind === "hosted");
		await exitOf(outcome.child);
		assert.equal(readCaptured(outFile).stdin, "Follow-up task\n");
	});

	void it("sweeps the terminals that gone owners left behind after each hosted start", async () => {
		const { dir, logFile } = useHostedFakes();
		const { invocation } = captureInvocation(dir, 0);

		const outcome = startHostedBackgroundChild({
			name: "sweeping child",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
			onOutput: () => {},
		});

		assert.equal(outcome?.kind, "hosted");
		assert.ok(outcome?.kind === "hosted");
		await exitOf(outcome.child);
		// The sweep runs in the background.
		await waitUntil(
			() => herdrCoreCalls(logFile).includes("ls --all --json --label pi-subagents.background.v1=1"),
			"the sweep's listing of hosted terminals",
			3000,
		);
	});

	void it("lets a continue child outlive the parent's terminal", async () => {
		const { dir, logFile } = useHostedFakes();
		const { invocation } = captureInvocation(dir, 0);

		const outcome = startHostedBackgroundChild({
			name: "kept",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "continue",
			onOutput: () => {},
		});

		assert.ok(outcome?.kind === "hosted");
		await exitOf(outcome.child);
		assert.match(herdrCoreCalls(logFile).find((line) => line.startsWith("run ")) ?? "", / --outlive-parent /);
	});

	void it("delivers a signal to the terminal program's group to the child exactly once", async () => {
		const { dir } = useHostedFakes();
		const countFile = join(dir, "count.txt");
		const readyFile = join(dir, "ready");

		// Pi's print mode exits at once, skipping its shutdown, on a second SIGTERM; the stand-in counts them.
		const script =
			"const fs = require('node:fs'); let n = 0; process.on('SIGTERM', () => { if (++n === 1) setTimeout(() => { fs.writeFileSync(process.argv[1], String(n)); process.exit(143); }, 300); }); fs.writeFileSync(process.argv[2], ''); setInterval(() => {}, 1000);";

		const outcome = startHostedBackgroundChild({
			name: "stopped",
			invocation: { command: process.execPath, args: ["-e", script, countFile, readyFile] },
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
			onOutput: () => {},
		});

		assert.ok(outcome?.kind === "hosted");
		const exited = exitOf(outcome.child);

		while (!existsSync(readyFile)) {
			// oxlint-disable-next-line no-await-in-loop -- waits for the stand-in to install its handler.
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		terminateBackgroundChildProcess(runningWith(outcome.child), "SIGTERM");
		await exited;

		assert.equal(readFileSync(countFile, "utf8"), "1");
	});

	void it("falls back to a plain process, closing the terminal, when the terminal cannot be tracked", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		const { invocation } = captureInvocation(dir, 0);

		// The plain fake starts t7 but reports no program pid for it.
		const outcome = startHostedBackgroundChild({
			name: "untracked",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
			onOutput: () => {},
		});

		assert.deepEqual(outcome, { kind: "fallback", reason: "herdr-core terminal t7 reports no program pid" });
		const calls = herdrCoreCalls(logFile);
		assert.deepEqual(calls.slice(-2), ["kill t7", "rm t7"]);
		const capsule = /run-child\.mjs (\S+)$/.exec(calls.find((line) => line.startsWith("run ")) ?? "")?.[1];
		assert.ok(capsule);
		assert.equal(existsSync(capsule), false, "the capsule is disposed");
	});

	void it("never starts the child in a terminal it cannot track, even when that terminal cannot be closed", async () => {
		const { dir, logFile } = useHostedFakes();
		// hc started the terminal but reports no pid, and refuses to kill it: the launcher waits at the start gate.
		process.env.FAKE_HC_GET_NO_PID = "1";
		process.env.FAKE_HC_KILL_FAIL = "1";
		// A slow answer gives the launcher time to look at the gate while the parent still tries to track it.
		process.env.FAKE_HC_GET_DELAY_MS = "1000";
		const ranFile = join(dir, "ran");

		const outcome = startHostedBackgroundChild({
			name: "untracked",
			invocation: {
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", ranFile],
			},
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
			onOutput: () => {},
		});

		assert.deepEqual(outcome, { kind: "fallback", reason: "herdr-core terminal t7 reports no program pid" });
		assert.ok(herdrCoreCalls(logFile).includes("kill t7"), "the untracked terminal is asked to end");
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(existsSync(ranFile), false, "the child never ran there, so a plain start runs it only once");
		const launcherGroup = JSON.parse(readFileSync(join(dir, "terminals", "t7.json"), "utf8")).pid;
		process.kill(-launcherGroup, "SIGKILL");
	});

	void it("takes only its terminal's identity from the core's environment, never values deny-env removes", async () => {
		const { dir } = useHostedFakes();
		const { outFile, invocation } = captureInvocation(dir, 0);
		// The core's environment carries values no deny-env filtered, under the HC_* pane-identity prefix too.
		process.env.FAKE_HC_CORE_ENV = JSON.stringify({ HERDR_TEST_SECRET: "from-core", HC_TEST_SECRET: "from-core" });
		process.env.PI_SUBAGENT_HOST_TEST_DENIED = "from-parent";

		try {
			const outcome = startHostedBackgroundChild({
				name: "identity",
				invocation,
				cwd: dir,
				envOverrides: {},
				denyPatterns: ["HERDR_TEST_SECRET", "PI_SUBAGENT_HOST_TEST_DENIED"],
				parentClosePolicy: "terminate",
				onOutput: () => {},
			});

			assert.ok(outcome?.kind === "hosted");
			await exitOf(outcome.child);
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

		const outcome = startHostedBackgroundChild({
			name: "missing",
			invocation: { command: join(dir, "no-such-pi"), args: [] },
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
			onOutput: () => {},
		});

		assert.ok(outcome?.kind === "hosted");
		const exited = exitOf(outcome.child);
		await assert.rejects(once(outcome.child, "spawn"), /the launcher could not start the child: .*ENOENT/);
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
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\necho 'plain child ran'\n");

		try {
			// The plain fake starts t7 but reports no pid for it, so the launch falls back.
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
				{ cleanupNoSessionSessionFile: () => {}, terminateBackgroundChildProcess },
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

	void it("hosts nothing outside a herdr-core terminal, even with herdr-core on PATH", () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		delete process.env.HC_TERMINAL_ID;
		const { invocation } = captureInvocation(dir, 0);

		const outcome = startHostedBackgroundChild({
			name: "plain",
			invocation,
			cwd: dir,
			envOverrides: {},
			denyPatterns: [],
			parentClosePolicy: "terminate",
			onOutput: () => {},
		});

		assert.equal(outcome, undefined);
		assert.equal(existsSync(logFile), false, "no herdr-core call is made");
	});

	void it("launches a background subagent in a terminal and reports its result through the watcher", async () => {
		const { dir, logFile } = useHostedFakes();
		const parentSession = join(dir, "parent.jsonl");
		writeFileSync(
			parentSession,
			`${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "", cwd: dir })}\n`,
		);
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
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
				{ cleanupNoSessionSessionFile: () => {}, terminateBackgroundChildProcess },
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
			await restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 });

			assert.equal(running.hostedTerminal, "t7");
			assert.ok(running.childProcess);
			const [code] = await exitOf(running.childProcess);

			assert.equal(code, 0);
			// The report-only run receives its instruction on stdin, as a spawned wrap-up run does.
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
		const { renameSync } = fs;

		// The rename happens, then the call reports an I/O error: the gate is open, so the child may run, and only once.
		const rename = mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
			renameSync(from, to);

			if (String(from).endsWith("/ready")) throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
		});

		syncBuiltinESMExports();

		try {
			const outcome = startHostedBackgroundChild({
				name: "published",
				invocation: countingInvocation(countFile),
				cwd: dir,
				envOverrides: {},
				denyPatterns: [],
				parentClosePolicy: "terminate",
				onOutput: () => {},
			});

			assert.equal(outcome?.kind, "hosted");
			assert.ok(outcome?.kind === "hosted");
			await exitOf(outcome.child);
			assert.equal(readFileSync(countFile, "utf8"), "1");
		} finally {
			rename.mock.restore();
			syncBuiltinESMExports();
		}
	});

	void it("falls back without starting the child when the gate's rename fails and its ready file stays", async () => {
		const { dir } = useHostedFakes();
		const countFile = join(dir, "runs");

		const rename = mock.method(fs, "renameSync", () => {
			throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
		});

		syncBuiltinESMExports();
		let outcome: ReturnType<typeof startHostedBackgroundChild>;

		try {
			outcome = startHostedBackgroundChild({
				name: "shut",
				invocation: countingInvocation(countFile),
				cwd: dir,
				envOverrides: {},
				denyPatterns: [],
				parentClosePolicy: "terminate",
				onOutput: () => {},
			});
		} finally {
			rename.mock.restore();
			syncBuiltinESMExports();
		}

		assert.deepEqual(outcome, { kind: "fallback", reason: "EIO: i/o error, rename" });
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(existsSync(countFile), false, "the shut gate never let the child run");
	});

	void it("reports a hosted child stopped before its launcher reported the start as cancelled", async () => {
		const { dir } = useHostedFakes();

		// A program that never writes a start report, as when the parent stops a child before its launcher reports.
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
			{ cleanupNoSessionSessionFile: () => {}, terminateBackgroundChildProcess },
			controller.signal,
		);

		controller.abort();
		const result = await watching;

		assert.equal(result.error, "cancelled");
	});
});
