import { appendFileSync, existsSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { mock } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import type { ProcessProbe, ProcessTableReader } from "../../src/runtime/process-group-liveness.ts";
import { clearRunOpenMarker, writeRunOpenMarker } from "../../src/session/run-open-marker.ts";
import { TIMEOUT_KILL_CONFIRM_MS } from "../../src/runtime/timeout-budget.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createDeferred,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
} from "../support/index.ts";

/**
 * A pid no real process can have, so the runtime's real group signal cannot
 * reach anything; the group probe and the process table are injected.
 */
const UNREACHABLE_PID = 42_424_242;

const ZOMBIE_ONLY_TABLE = ` ${UNREACHABLE_PID} Z\n`;

const POLL_MS = 1000;

// These tests advance virtual time. Bound stalled promises in real time so a
// broken settlement fails this suite instead of waiting for an outer command limit.
const WALL_CLOCK_TIMEOUT_MS = 30_000;

const dirs: string[] = [];

const alwaysExists: ProcessProbe = { platform: "linux", kill: () => true };

function errorWithCode(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** A group the kernel reports as existing until the fake clock reaches `stopsAt`. */
function groupGoneAt(stopsAt: number): ProcessProbe {
	return {
		platform: "linux",
		kill() {
			if (Date.now() >= stopsAt) throw errorWithCode("ESRCH");

			return true;
		},
	};
}

/** A group that exists, counting how often anything asked the kernel about it. */
function countingProbe(): ProcessProbe & { calls: () => number } {
	let calls = 0;

	return {
		platform: "linux",
		kill() {
			calls += 1;

			return true;
		},
		calls: () => calls,
	};
}

const psIsMissing: ProcessTableReader = () => Promise.reject(errorWithCode("ENOENT"));

function childWithPid(): ChildProcess {
	const child = new ChildProcess();
	Object.defineProperty(child, "pid", { value: UNREACHABLE_PID });

	return child;
}

function makeSession(): string {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(child: ChildProcess, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
		id: "settlement-child",
		name: "settlement-child",
		task: "Report and linger",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: makeSession(),
		childProcess: child,
		...overrides,
	};
}

/** Advances the fake clock in small steps so timers and the promise callbacks they release interleave. */
async function advanceClock(ms: number): Promise<void> {
	for (let elapsed = 0; elapsed < ms; elapsed += 25) {
		mock.timers.tick(25);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each step must let the promise callbacks it released run first.
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function enableFakeClock(): number {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });

	return Date.now();
}

function appendFinalReport(sessionFile: string): void {
	appendFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "message",
			id: "final-report",
			message: { role: "assistant", content: [{ type: "text", text: "Final report." }] },
		})}\n`,
	);
}

/** Aborts a watched child whose leader exits at once while its group still exists. */
function watchAbortedChild(probe: ProcessProbe, readProcessTable: ProcessTableReader) {
	const child = childWithPid();
	const controller = new AbortController();
	const running = makeRunning(child, { noSession: true });

	const watching = watchBackgroundSubagentWithRuntime(
		running,
		{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
		controller.signal,
		{ timeoutKillEscalationMs: 700, processProbe: probe, readProcessTable },
	);

	controller.abort();
	child.emit("exit", 143);

	return { watching, running };
}

void describe("background watch settlement", { timeout: WALL_CLOCK_TIMEOUT_MS }, () => {
	afterEach(() => {
		mock.timers.reset();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("reaps a child whose stable terminal report outlives the grace while its group exists", async () => {
		const startedAt = enableFakeClock();
		const child = childWithPid();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(child, { autoExit: true, startTime: startedAt });
		appendFinalReport(running.sessionFile);

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					signals.push(signal);
				},
			},
			new AbortController().signal,
			{ processProbe: alwaysExists, readProcessTable: psIsMissing },
		);

		await advanceClock(2 * POLL_MS + 500);
		assert.deepEqual(signals, ["SIGTERM"]);

		writeSubagentExitSidecar(running.sessionFile, { type: "done", exitCode: 0 });
		child.emit("exit", 143);
		const result = await watching;
		assert.equal(result.summarySource, "watcher-reaped");
		assert.equal(result.exitCode, 0, "reap provenance does not change sidecar exit semantics");
		assert.equal(
			result.summary,
			"The caller's watcher sent SIGTERM after the child's final report stayed unchanged.\n\nFinal report.",
		);
	});

	void it("does not reap a child whose run is open (run-open marker), and reaps it once the marker is gone", async () => {
		// A background child ends a turn with text while its run is open: it holds for its own children (ticket 15), or
		// Pi continues the run with a report queued while that turn streamed (issue 17). That text is no finished answer.
		const startedAt = enableFakeClock();
		const child = childWithPid();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(child, { autoExit: true, startTime: startedAt });
		appendFinalReport(running.sessionFile);
		writeRunOpenMarker(running.sessionFile);

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					signals.push(signal);
				},
			},
			new AbortController().signal,
			{ processProbe: alwaysExists, readProcessTable: psIsMissing },
		);

		await advanceClock(5 * POLL_MS);
		assert.deepEqual(signals, [], "a child with an open run is not reaped");

		clearRunOpenMarker(running.sessionFile);
		await advanceClock(2 * POLL_MS + 500);
		assert.deepEqual(signals, ["SIGTERM"], "the stable report counts again once the run settled");

		child.emit("exit", 0);
		await watching;
	});

	void it("does not supervise the session file of a no-session child that has no warning threshold", async () => {
		// Only a wrap-up restart persists a no-session child's transcript; without a
		// threshold the file at the session path is not a transcript the watcher reads.
		const startedAt = enableFakeClock();
		const child = childWithPid();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(child, { autoExit: true, noSession: true, startTime: startedAt });
		appendFinalReport(running.sessionFile);

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					signals.push(signal);
				},
			},
			new AbortController().signal,
			{ processProbe: alwaysExists, readProcessTable: psIsMissing },
		);

		await advanceClock(3 * POLL_MS);
		assert.deepEqual(signals, []);

		child.emit("exit", 0);
		await watching;
	});

	void it("sends no signal to a group the watcher already found gone, even when the report is stable", async () => {
		const startedAt = enableFakeClock();
		const child = childWithPid();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(child, { autoExit: true, startTime: startedAt });
		appendFinalReport(running.sessionFile);

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					signals.push(signal);
				},
			},
			new AbortController().signal,
			// The report is first seen on the first poll and is stable on the second, the poll that finds the group gone.
			{ processProbe: groupGoneAt(startedAt + 2 * POLL_MS), readProcessTable: psIsMissing },
		);

		await advanceClock(2 * POLL_MS + 500);
		const result = await watching;

		assert.deepEqual(signals, [], "a signal now could reach a process that reused the group id");
		assert.equal(result.name, "settlement-child");
	});

	void it("leaves a group that vanished after the leader exited to its group check, not to the reaper", async () => {
		const startedAt = enableFakeClock();
		const child = childWithPid();
		const controller = new AbortController();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(child, { autoExit: true, startTime: startedAt });
		appendFinalReport(running.sessionFile);
		const scan = createDeferred<string>();

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					signals.push(signal);
				},
			},
			controller.signal,
			// A scan that never answers keeps the group check waiting while the group disappears.
			{ processProbe: groupGoneAt(startedAt + 1500), readProcessTable: () => scan.promise },
		);

		controller.abort();
		child.emit("exit", 143);
		await advanceClock(2 * POLL_MS + 500);

		assert.deepEqual(signals, [], "a signal now could reach a process that reused the group id");

		scan.resolve("");
		await advanceClock(100);
		await watching;
	});

	void it("does not call the stop of a child without a process group unconfirmed", async () => {
		enableFakeClock();
		const child = new ChildProcess();
		const controller = new AbortController();
		const running = makeRunning(child, { noSession: true });
		let settled = false;

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
			controller.signal,
			{ timeoutKillEscalationMs: 700, processProbe: alwaysExists, readProcessTable: psIsMissing },
		).then((result) => {
			settled = true;

			return result;
		});

		controller.abort();
		// Past the escalation grace and the confirmation window: a child with no group has nothing to confirm.
		await advanceClock(700 + TIMEOUT_KILL_CONFIRM_MS + 500);
		assert.equal(settled, false, "the watcher gave a verdict before the child exited");

		child.emit("exit", 143);
		const result = await watching;

		assert.equal(result.timeoutKillFailed, undefined);
	});

	void it("runs one group check at a time while a process-table scan is pending", async () => {
		enableFakeClock();
		const probe = countingProbe();
		const scan = createDeferred<string>();
		const { watching } = watchAbortedChild(probe, () => scan.promise);
		const callsAfterExit = probe.calls();

		await advanceClock(500);
		assert.ok(
			probe.calls() - callsAfterExit <= 3,
			`${probe.calls() - callsAfterExit} group checks piled up behind one pending scan`,
		);

		scan.resolve(ZOMBIE_ONLY_TABLE);
		await advanceClock(100);
		await watching;
	});

	void it("stops checking the group once the watch has settled", async () => {
		enableFakeClock();
		const probe = countingProbe();
		const { watching } = watchAbortedChild(probe, () => Promise.resolve(ZOMBIE_ONLY_TABLE));

		await advanceClock(100);
		const result = await watching;
		assert.equal(result.name, "settlement-child");

		const callsAtSettlement = probe.calls();
		await advanceClock(500);

		assert.equal(probe.calls(), callsAtSettlement, "a settled watch kept polling the group");
	});

	// A finished generation leaves no kill escalation armed: the wrap-up replacement's spent budget is enforced at once.
	void it("stops a wrap-up replacement at its first check after the hard budget, not after the previous escalation", async () => {
		const startedAt = enableFakeClock();
		const firstChild = childWithPid();
		const replacement = childWithPid();
		let groupExists = true;
		const signals: Array<{ generation: "first" | "replacement"; signal: NodeJS.Signals }> = [];

		const running = makeRunning(firstChild, {
			timeoutBudget: { timeoutSeconds: 4 },
			timeoutWarnThreshold: 50,
			startTime: startedAt,
		});

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(current, signal) {
					const child = current.childProcess;
					signals.push({ generation: child === firstChild ? "first" : "replacement", signal });

					if (signal !== "SIGTERM") return;
					groupExists = false;
					child?.emit("exit", 143);
				},
				async restartForTimeoutWrapUp(current) {
					current.childProcess = replacement;
					groupExists = true;
				},
			},
			new AbortController().signal,
			{
				processProbe: {
					platform: "linux",
					kill() {
						if (!groupExists) throw errorWithCode("ESRCH");

						return true;
					},
				},
				readProcessTable: psIsMissing,
			},
		);

		// Wrap-up at 2 s stops the first generation; the hard budget runs out at 4 s.
		await advanceClock(4000 + POLL_MS + 100);

		assert.deepEqual(
			signals.map(({ generation, signal }) => [generation, signal]),
			[
				["first", "SIGTERM"],
				["replacement", "SIGTERM"],
			],
		);
		assert.equal((await watching).timedOut, "timeout");
	});

	void it("does not rewrite a consumed timeout verdict when a late scan answer arrives", async () => {
		const startedAt = enableFakeClock();
		const child = childWithPid();
		const scan = createDeferred<string>();
		const escalationMs = 200;
		const running = makeRunning(child, { timeoutBudget: { timeoutSeconds: 1 }, startTime: startedAt - 2000 });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					if (signal === "SIGTERM") child.emit("exit", 143);
				},
			},
			new AbortController().signal,
			{ timeoutKillEscalationMs: escalationMs, processProbe: alwaysExists, readProcessTable: () => scan.promise },
		);

		// The scan never answers, so the cleanup deadline files the verdict.
		await advanceClock(POLL_MS + escalationMs + TIMEOUT_KILL_CONFIRM_MS + 100);
		const result = await watching;
		const verdictFile = `${running.sessionFile}.timeout`;

		assert.equal(result.timedOut, "timeout");
		assert.equal(existsSync(verdictFile), true, "the parent records the budget kill beside the session");

		// A resume clears the verdict; the scan answering afterwards must not bring it back.
		rmSync(verdictFile);
		scan.resolve(ZOMBIE_ONLY_TABLE);
		await advanceClock(100);

		assert.equal(existsSync(verdictFile), false);
	});
});
