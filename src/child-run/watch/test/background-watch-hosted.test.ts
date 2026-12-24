import { EventEmitter } from "node:events";
import { watchBackgroundSubagentWithRuntime } from "../background-watch.ts";
import type { ProcessProbe } from "../../../process/process-group-liveness.ts";
import type { BackgroundChildProcess, RunningSubagent } from "../../../types.ts";
import { assert, createSessionFile, createTestDir, it } from "../../../../test/support/index.ts";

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

const runtime = { cleanupNoSessionSessionFile: () => {}, terminateBackgroundChildProcess: () => {} };

void it("waits for a hosted child's exit report that follows the end of its group, with its code and output", async () => {
	const child = new HostedChildStandIn();
	const running = hostedRunning(child);

	const watching = watchBackgroundSubagentWithRuntime(running, runtime, new AbortController().signal, {
		processProbe: goneGroupProbe,
		hostedExitReportGraceMs: 10_000,
	});

	setTimeout(() => {
		running.stdoutTail = "error: no API key for provider";
		running.stderrTail = running.stdoutTail;
		child.report(1);
	}, 2500).unref();
	const result = await watching;

	assert.equal(result.exitCode, 1);
	assert.equal(result.summary, "Background agent exited with code 1\n\nerror: no API key for provider");
});

void it("ends the watch without the report once the grace after the group's end runs out", async () => {
	const child = new HostedChildStandIn();
	const running = hostedRunning(child);
	const started = Date.now();

	const result = await watchBackgroundSubagentWithRuntime(running, runtime, new AbortController().signal, {
		processProbe: goneGroupProbe,
		hostedExitReportGraceMs: 1500,
	});

	assert.equal(result.exitCode, 1);
	assert.ok(Date.now() - started >= 1500, "the watch waited for the grace");
});
