import { EventEmitter } from "node:events";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import type { ProcessProbe } from "../../src/runtime/process-group-liveness.ts";
import type { BackgroundChildProcess, RunningSubagent } from "../../src/types.ts";
import { assert, createSessionFile, createTestDir, it } from "../support/index.ts";

// A background child that a herdr-core terminal hosts reports its exit through hc a moment after its process group
// ended (README "herdr-core children"); the watcher waits a bounded time for that report.

const GROUP_PID = 4242;

/** The hosted terminal's program as the watcher sees it: an exit that a test reports when it chooses. */
class HostedChildStandIn extends EventEmitter implements BackgroundChildProcess {
	readonly pid = GROUP_PID;

	readonly stdin = null;

	readonly stdout = null;

	readonly stderr = null;

	readonly spawnargs = ["herdr-core-terminal"];

	exitCode: number | null = null;

	signalCode: NodeJS.Signals | null = null;

	kill(): boolean {
		return true;
	}

	ref(): void {}

	unref(): void {}

	report(code: number): void {
		this.exitCode = code;
		this.emit("exit", code, null);
	}
}

/** The kernel reports the group gone from the start: the program already ended. */
const goneGroupProbe: ProcessProbe = {
	platform: "linux",
	kill: () => {
		throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
	},
};

function hostedRunning(child: BackgroundChildProcess): RunningSubagent {
	const dir = createTestDir();

	return {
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
}

const runtime = { cleanupNoSessionSessionFile: () => {}, terminateBackgroundChildProcess: () => {} };

void it("waits for a hosted child's exit report that follows the end of its group, with its code and output", async () => {
	const child = new HostedChildStandIn();
	const running = hostedRunning(child);

	const watching = watchBackgroundSubagentWithRuntime(running, runtime, new AbortController().signal, {
		processProbe: goneGroupProbe,
		hostedExitReportGraceMs: 10_000,
	});

	// Two of the watcher's one-second polls see the group gone before hc reports. The report brings the output tail.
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

	// No exit code and no sidecar: the runtime's default failure code.
	assert.equal(result.exitCode, 1);
	assert.ok(Date.now() - started >= 1500, "the watch waited for the grace");
});
