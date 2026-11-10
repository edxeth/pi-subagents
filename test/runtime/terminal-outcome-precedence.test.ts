import { ChildProcess } from "node:child_process";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import { watchSubagentWithRuntime } from "../../src/runtime/interactive-watch.ts";
import { routeSubagentOutcome } from "../../src/runtime/result-router.ts";
import { waitForSubagentResult } from "../../src/runtime/wait.ts";
import { buildCompletedSubagentResult } from "../../src/runtime/state.ts";
import type { PollResult } from "../../src/mux/poll.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { JsonObject } from "../../src/session/session-json.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import {
	afterEach,
	assert,
	beforeEach,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
	sleep,
} from "../support/index.ts";

/**
 * Parent-side rows of ADR 0006 "Terminal outcome precedence" that the timeout
 * suites do not cover: a stop by the parent or the user (row 1) outranks
 * whatever the child recorded on its way out, a "needs input" included, and a
 * "needs input" recorded before the soft threshold skips the timeout wrap-up
 * restart (row 2 before the wrap-up rows). The map of every row to its test is
 * `.scratch/subagent-comms/validation/08/precedence-map.md`.
 */

const dirs: string[] = [];

/** A pid above the Linux and macOS pid limits. */
const UNREACHABLE_PID = 42_424_242;

const NEEDS_INPUT = { type: "ping", name: "child", message: "Which branch should I use?" } as const;

function settleWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`watcher did not settle within ${ms}ms: ${label}`)), ms);
			timer.unref?.();
		}),
	]);
}

function makeSession(): string {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [
		{ type: "session", id: "sess", version: 3 },
		{
			type: "message",
			id: "a1",
			message: { role: "assistant", content: [{ type: "text", text: "Halfway through the sweep." }] },
		},
	]);
}

function makeRunning(sessionFile: string, overrides: Partial<RunningSubagent>): RunningSubagent {
	return {
		id: "child",
		name: "child",
		task: "Sweep the repo",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		...overrides,
	};
}

/** The text the parent's model reads for a result: the routed delivery, and the result of a wait (a sync launch). */
async function deliveredTexts(
	running: RunningSubagent,
	result: SubagentResult,
): Promise<{ routed: string; waited: string }> {
	const sent: string[] = [];

	routeSubagentOutcome({
		pi: {
			sendMessage(message) {
				// The routed content is a string; JSON keeps it searchable whatever its shape.
				sent.push(JSON.stringify(message.content));
			},
		},
		running: { ...running },
		result,
		formatElapsed: (elapsed) => `${elapsed}s`,
		updateWidget() {},
	});
	const cached = buildCompletedSubagentResult(running, result);

	const waited = await waitForSubagentResult(
		{ id: running.id },
		{
			runningSubagents: new Map(),
			completedSubagentResults: new Map(),
			findTrackedSubagent: () => ({ id: cached.id, cached }),
			cacheCompletedSubagentResult: () => assert.fail("a cached result is not cached again"),
			updateWidget() {},
			deliverCompletedSubagentResultViaSteer: () => assert.fail("a wait does not steer"),
			stopRunningSubagent: () => assert.fail("a wait for a finished child stops nothing"),
			closeSurface() {},
			parentExitSignal: new AbortController().signal,
		},
	);

	return {
		routed: sent.join("\n"),
		waited: waited.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
	};
}

/** Cancellation is what the model reads; the time limit is at most context (ADR 0006 precedence, row 1). */
async function assertDeliveredAsCancelled(running: RunningSubagent, result: SubagentResult): Promise<void> {
	const { routed, waited } = await deliveredTexts(running, result);

	for (const text of [routed, waited]) {
		assert.match(text, /Subagent cancelled/, text);
		assert.doesNotMatch(text, /ran out of time/, text);
	}

	assert.match(waited, /^Sub-agent "child" was cancelled/, waited);
}

/** What the parent's router makes of a result: a ping delivery or a completion status. */
function routedKind(running: RunningSubagent, result: SubagentResult): string {
	const routed = routeSubagentOutcome({
		// The delivered text is not under test here; only the kind of outcome is.
		pi: { sendMessage() {} },
		running,
		result,
		formatElapsed: (elapsed) => `${elapsed}s`,
		updateWidget() {},
	});

	return routed.kind === "ping" ? "needs input" : routed.completed.status;
}

void describe("terminal outcome precedence on the parent side (ADR 0006)", () => {
	let savedMux: string | undefined;

	beforeEach(() => {
		savedMux = process.env.PI_SUBAGENT_MUX;
		// Keeps the interactive watcher off the zellij file-polling branch.
		process.env.PI_SUBAGENT_MUX = "tmux";
	});

	afterEach(() => {
		if (savedMux == null) delete process.env.PI_SUBAGENT_MUX;
		else process.env.PI_SUBAGENT_MUX = savedMux;

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	for (const sidecar of [{ type: "done" }, NEEDS_INPUT] satisfies JsonObject[]) {
		void it(`row 1: a background child the parent stops is cancelled, also when its sidecar says ${sidecar.type}`, async () => {
			const sessionFile = makeSession();
			const child = new ChildProcess();
			const controller = new AbortController();
			const running = makeRunning(sessionFile, { childProcess: child });

			const watching = watchBackgroundSubagentWithRuntime(
				running,
				{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
				controller.signal,
			);

			// The child recorded its outcome; then the parent's kill stops it, and it exits cleanly.
			writeSubagentExitSidecar(sessionFile, sidecar);
			controller.abort();
			child.emit("exit", 0);
			const result = await settleWithin(watching, 3000, "stopped background child");

			assert.equal(result.error, "cancelled");
			assert.equal(result.ping, undefined, "a cancel result carries no question");
			assert.notEqual(result.exitCode, 0);
			assert.equal(buildCompletedSubagentResult(running, result).status, "cancelled");
			assert.equal(routedKind(running, result), "cancelled");
		});
	}

	// Row 1 comes before row 3: a stop by the parent while the time-limit kill is under way is still a stop.
	for (const sidecar of [{ type: "done" }, NEEDS_INPUT] satisfies JsonObject[]) {
		void it(`row 1 over row 3: a background child stopped during its time-limit kill is cancelled, also when its sidecar says ${sidecar.type}`, async () => {
			const sessionFile = makeSession();
			const child = new ChildProcess();
			const controller = new AbortController();

			const running = makeRunning(sessionFile, {
				childProcess: child,
				timeoutExpiry: { kind: "timeout", seconds: 1 },
			});

			const watching = watchBackgroundSubagentWithRuntime(
				running,
				{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
				controller.signal,
			);

			writeSubagentExitSidecar(sessionFile, sidecar);
			controller.abort();
			child.emit("exit", 0);
			const result = await settleWithin(watching, 3000, "background child stopped during its time-limit kill");

			await assertDeliveredAsCancelled(running, result);

			assert.equal(result.error, "cancelled");
			assert.equal(result.ping, undefined);
			assert.equal(routedKind(running, result), "cancelled");
		});

		void it(`row 1 over row 3: the same stop is cancelled when the group cannot be confirmed stopped (sidecar ${sidecar.type})`, async () => {
			const sessionFile = makeSession();
			const child = new ChildProcess();
			// A pid no process can have: the abort's real group signal reaches nothing; the probes below decide.
			Object.defineProperty(child, "pid", { value: UNREACHABLE_PID });
			const controller = new AbortController();

			const running = makeRunning(sessionFile, {
				childProcess: child,
				timeoutExpiry: { kind: "timeout", seconds: 1 },
			});

			const watching = watchBackgroundSubagentWithRuntime(
				running,
				{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
				controller.signal,
				{
					timeoutKillEscalationMs: 100,
					processProbe: { platform: "linux", kill: () => true },
					readProcessTable: () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
				},
			);

			writeSubagentExitSidecar(sessionFile, sidecar);
			controller.abort();
			child.emit("exit", 0);
			const result = await settleWithin(watching, 3000, "unconfirmed group stopped during its time-limit kill");

			await assertDeliveredAsCancelled(running, result);

			assert.equal(result.timeoutKillFailed, true);
			assert.equal(result.error, "cancelled");
			// The unconfirmed-group result says that processes may still run (buildBackgroundUnconfirmedAbortResult).
			assert.equal(result.summary, "Subagent cancelled, but its process group could not be confirmed stopped.");
			assert.equal(result.ping, undefined);
			assert.equal(routedKind(running, result), "cancelled");
		});
	}

	void it("row 1: a pane child the parent stops is cancelled, also after it recorded needs input", async () => {
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, NEEDS_INPUT);
		const controller = new AbortController();
		const running = makeRunning(sessionFile, { mode: "interactive", surface: "pi-subagents-nonexistent-surface" });

		const watching = watchSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
				// The real poll rejects once the watcher's signal aborts.
				pollForExit(_surface: string, signal: AbortSignal) {
					return new Promise<PollResult>((_resolve, reject) => {
						signal.addEventListener("abort", () => reject(new Error("Aborted while waiting for subagent to finish")));
					});
				},
			},
			controller.signal,
		);

		controller.abort();
		const result = await settleWithin(watching, 3000, "stopped pane child");

		assert.equal(result.ping, undefined);
		assert.equal(routedKind(running, result), "cancelled");
	});

	void it("row 2: a needs input recorded before the soft threshold skips the background wrap-up restart", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		let restarts = 0;
		const signals: NodeJS.Signals[] = [];

		const running = makeRunning(sessionFile, {
			childProcess: child,
			timeoutBudget: { timeoutSeconds: 2 },
			timeoutWarnThreshold: 50,
		});

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				async restartForTimeoutWrapUp() {
					restarts += 1;
				},
				// The soft threshold interrupts the child while its question is being recorded:
				// the question owns the sidecar before the process stops, and the shutdown's
				// `done` cannot replace it (first outcome wins), so only the question is written.
				terminateBackgroundChildProcess(_running, signal) {
					signals.push(signal);

					if (signal !== "SIGTERM") return;
					writeSubagentExitSidecar(sessionFile, NEEDS_INPUT);
					child.emit("exit", 0);
				},
			},
			new AbortController().signal,
		);

		const result = await settleWithin(watching, 4000, "background child with a question at the soft threshold");

		assert.deepEqual(signals, ["SIGTERM"], "the soft threshold still interrupts the child");
		assert.equal(restarts, 0, "no report-only wrap-up run starts");
		assert.deepEqual(result.ping, { name: "child", message: "Which branch should I use?" });
		assert.equal(result.timedOut, undefined);
		assert.equal(routedKind(running, result), "needs input");
	});

	// Ticket 14: the reply deadline is the child's, not a time limit. A child that reached it records "needs input"
	// and exits 0 (test/tools/answer-wait-process.test.ts); its time limit has not fired, so row 2 decides.
	void it("row 2: a background child that reached its reply deadline under an unexpired timeout ends as needs input, not a timeout", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();

		const running = makeRunning(sessionFile, {
			childProcess: child,
			timeoutBudget: { timeoutSeconds: 600, idleTimeoutSeconds: 300 },
		});

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess: () => assert.fail("no time limit fired") },
			new AbortController().signal,
		);

		writeSubagentExitSidecar(sessionFile, NEEDS_INPUT);
		child.emit("exit", 0);
		const result = await settleWithin(watching, 3000, "background child at its reply deadline");

		assert.equal(result.timedOut, undefined);
		assert.deepEqual(result.ping, { name: "child", message: "Which branch should I use?" });
		assert.equal(routedKind(running, result), "needs input");
	});

	const paneReads: Array<{ label: string; read: () => PollResult; sidecar: boolean }> = [
		{ label: "the exit sidecar", read: () => ({ reason: "sentinel", exitCode: 0 }), sidecar: true },
		{
			label: "the pane's own poll",
			read: () => ({ reason: "ping", exitCode: 0, ping: { name: "child", message: NEEDS_INPUT.message } }),
			sidecar: false,
		},
	];

	for (const { label, read, sidecar } of paneReads) {
		void it(`row 2: a needs input recorded before the soft threshold skips the pane wrap-up restart (read from ${label})`, async () => {
			const sessionFile = makeSession();
			let restarts = 0;
			let surfaceClosed = false;
			let releasePoll: (() => void) | undefined;

			const running = makeRunning(sessionFile, {
				mode: "interactive",
				surface: "pi-subagents-nonexistent-surface",
				timeoutBudget: { timeoutSeconds: 2 },
				timeoutWarnThreshold: 50,
			});

			const result = await settleWithin(
				watchSubagentWithRuntime(
					running,
					{
						cleanupNoSessionSessionFile() {},
						// The soft threshold closes the pane while the child records its question.
						async closeRunningSurface() {
							if (sidecar) writeSubagentExitSidecar(sessionFile, NEEDS_INPUT);
							surfaceClosed = true;
							releasePoll?.();
						},
						async restartForTimeoutWrapUp() {
							restarts += 1;
						},
						async pollForExit(_surface: string, _signal: AbortSignal, options: { onTick?: (elapsed: number) => void }) {
							// Past the soft threshold (1 s of 2 s): the tick closes the pane for the wrap-up.
							await sleep(1050);

							if (!surfaceClosed) {
								const closed = new Promise<void>((resolve) => {
									releasePoll = resolve;
								});

								options.onTick?.(0);
								await closed;
							}

							return read();
						},
					},
					new AbortController().signal,
				),
				4000,
				`pane child with a question at the soft threshold (${label})`,
			);

			assert.equal(surfaceClosed, true, "the soft threshold still closes the pane");
			assert.equal(restarts, 0, "no report-only wrap-up run starts");
			assert.equal(result.ping?.message, NEEDS_INPUT.message);
			assert.equal(result.timedOut, undefined);
		});
	}

	const crashes: Array<{ recorded: JsonObject | null; winner: string }> = [
		{ recorded: NEEDS_INPUT, winner: "needs input" },
		{ recorded: null, winner: "failed" },
	];

	for (const { recorded, winner } of crashes) {
		void it(`rows 2 and 4: a background child that crashes ${recorded ? "after recording needs input" : "with no recorded outcome"} ends as ${winner}`, async () => {
			const sessionFile = makeSession();
			const child = new ChildProcess();
			const running = makeRunning(sessionFile, { childProcess: child });

			const watching = watchBackgroundSubagentWithRuntime(
				running,
				{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
				new AbortController().signal,
			);

			if (recorded) writeSubagentExitSidecar(sessionFile, recorded);
			// Killed from outside (SIGKILL), so its shutdown handler wrote nothing.
			child.emit("exit", 137);
			const result = await settleWithin(watching, 3000, "crashed background child");

			assert.equal(routedKind(running, result), winner);
		});
	}

	const operatorCloses: Array<{ recorded: JsonObject; winner: string }> = [
		{ recorded: NEEDS_INPUT, winner: "needs input" },
		{ recorded: { type: "done" }, winner: "completed" },
	];

	for (const { recorded, winner } of operatorCloses) {
		void it(`rows 2 and 5: after a takeover, the operator closing the pane ends the run as ${winner}`, async () => {
			const sessionFile = makeSession();

			const running = makeRunning(sessionFile, {
				mode: "interactive",
				autoExit: true,
				surface: "pi-subagents-nonexistent-surface",
			});

			const result = await settleWithin(
				watchSubagentWithRuntime(
					running,
					{
						cleanupNoSessionSessionFile() {},
						async closeRunningSurface() {},
						// The operator closes the pane: an ask-and-end question recorded before the
						// takeover owns the sidecar; otherwise the shutdown writes its ordinary done.
						async pollForExit() {
							writeSubagentExitSidecar(sessionFile, recorded);

							return { reason: "sentinel", exitCode: 0 };
						},
					},
					new AbortController().signal,
				),
				3000,
				"pane closed by the operator",
			);

			assert.equal(routedKind(running, result), winner);
		});
	}
});
