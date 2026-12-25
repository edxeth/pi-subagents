import { refuseWrapUpRestart } from "../../../../test/support/wrap-up-restart.ts";
import { EventEmitter } from "node:events";
import { watchBackgroundSubagentWithRuntime } from "../background-watch.ts";
import type { ProcessProbe } from "../../../process/process-group-liveness.ts";
import type { BackgroundChildProcess, RunningSubagent } from "../../../types.ts";
import { mock } from "node:test";
import {
	afterEach,
	assert,
	beforeEach,
	createSessionFile,
	createTestDir,
	describe,
	it,
} from "../../../../test/support/index.ts";

const GROUP_PID = 4242;

class HostedChildStandIn extends EventEmitter implements BackgroundChildProcess {
	readonly pid = GROUP_PID;

	readonly stdin = null;

	readonly stdout = null;

	readonly stderr = null;

	readonly spawnargs = ["herdr-core-terminal"];

	exitCode: number | null = null;

	signalCode: NodeJS.Signals | null = null;

	kill() {
		return true;
	}

	ref() {}

	unref() {}

	report(code: number) {
		this.exitCode = code;
		this.emit("exit", code, null);
	}
}

const goneGroupProbe: ProcessProbe = {
	platform: "linux",
	kill: () => {
		throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
	},
};

function hostedRunning(child: BackgroundChildProcess) {
	const dir = createTestDir();

	const runningSubagent: RunningSubagent = {
		id: "hosted",
		name: "hosted",
		task: "Task",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile: createSessionFile(dir, [{ type: "session", version: 3, id: "hosted", cwd: dir }]),
		childProcess: child,
		hostedTerminal: "t7",
		noSession: false,
	};

	return runningSubagent;
}

const runtime = {
	restartForTimeoutWrapUp: refuseWrapUpRestart,
	cleanupNoSessionSessionFile: () => {},
	terminateBackgroundChildProcess: () => {},
};

async function advanceClock(ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed += 100) {
		mock.timers.tick(100);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each step must let the promise callbacks it released run first.
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function watchHostedChild(running: RunningSubagent) {
	let settled = false;

	const watching = watchBackgroundSubagentWithRuntime(running, runtime, new AbortController().signal, {
		processProbe: goneGroupProbe,
	}).finally(() => {
		settled = true;
	});

	return { watching, settled: () => settled };
}

void describe("background watch of a hosted child whose group ended", () => {
	beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 }));

	afterEach(() => mock.timers.reset());

	void it("waits for a hosted child's exit report that follows the end of its group, with its code and output", async () => {
		const child = new HostedChildStandIn();
		const running = hostedRunning(child);
		const watch = watchHostedChild(running);

		await advanceClock(2500);
		assert.equal(watch.settled(), false, "the group's end alone is not the report");
		running.stdoutTail = "error: no API key for provider";
		running.stderrTail = running.stdoutTail;
		child.report(1);
		const result = await watch.watching;

		assert.equal(result.exitCode, 1);
		assert.equal(result.summary, "Background agent exited with code 1\n\nerror: no API key for provider");
	});

	void it("ends the watch without the report once the grace after the group's end runs out", async () => {
		const watch = watchHostedChild(hostedRunning(new HostedChildStandIn()));

		await advanceClock(5000);
		assert.equal(watch.settled(), false, "the watch waited for the grace");
		await advanceClock(2000);

		assert.equal(watch.settled(), true);
		assert.equal((await watch.watching).exitCode, 1);
	});
});
