import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { ChildProcess } from "node:child_process";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { watchSubagentWithRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import { routeSubagentOutcome } from "../../src/child-run/result-router.ts";
import { waitForSubagentResult } from "../../src/child-run/wait.ts";
import { buildCompletedSubagentResult } from "../../src/child-run/state.ts";
import type { PollResult } from "../../src/mux/poll.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { JsonObject } from "../../src/session/session-json.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { ChildWithPid } from "../support/child-with-pid.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";

const dirs: string[] = [];

const UNREACHABLE_PID = 42_424_242;

const NEEDS_INPUT = { type: "ping", name: "child", message: "Which branch should I use?" } as const;

function settleWithin<T>(promise: Promise<T>, ms: number, label: string) {
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`watcher did not settle within ${ms}ms: ${label}`)), ms);
			timer.unref?.();
		}),
	]);
}

function makeSession() {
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

function makeRunning(sessionFile: string, overrides: Partial<RunningSubagent>) {
	const runningSubagent: RunningSubagent = {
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

	return runningSubagent;
}

async function deliveredTexts(running: RunningSubagent, result: SubagentResult) {
	const sent: string[] = [];

	routeSubagentOutcome({
		pi: {
			sendMessage(message) {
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

async function assertDeliveredAsCancelled(running: RunningSubagent, result: SubagentResult) {
	const { routed, waited } = await deliveredTexts(running, result);

	for (const text of [routed, waited]) {
		assert.match(text, /Subagent cancelled/, text);
		assert.doesNotMatch(text, /ran out of time/, text);
	}

	assert.match(waited, /^Sub-agent "child" was cancelled/, waited);
}

function routedKind(running: RunningSubagent, result: SubagentResult) {
	const routed = routeSubagentOutcome({
		pi: { sendMessage() {} },
		running,
		result,
		formatElapsed: (elapsed) => `${elapsed}s`,
		updateWidget() {},
	});

	return routed.kind === "ping" ? "needs input" : routed.completed.status;
}

void describe("terminal outcome precedence on the parent side (ADR 0006)", () => {
	afterEach(() => {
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
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess() {},
				},
				controller.signal,
			);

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
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess() {},
				},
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
			const child = new ChildWithPid(UNREACHABLE_PID);
			const controller = new AbortController();

			const running = makeRunning(sessionFile, {
				childProcess: child,
				timeoutExpiry: { kind: "timeout", seconds: 1 },
			});

			const watching = watchBackgroundSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess() {},
				},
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
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
				waitForExit(_surface: string, signal: AbortSignal) {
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

	void it("row 2: a background child that reached its reply deadline under an unexpired timeout ends as needs input, not a timeout", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();

		const running = makeRunning(sessionFile, {
			childProcess: child,
			timeoutBudget: { timeoutSeconds: 600, idleTimeoutSeconds: 300 },
		});

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess: () => assert.fail("no time limit fired"),
			},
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

			const running = makeRunning(sessionFile, {
				mode: "interactive",
				surface: "pi-subagents-nonexistent-surface",
				startTime: Date.now() - 1500,
				timeoutBudget: { timeoutSeconds: 2 },
				timeoutWarnThreshold: 50,
			});

			const result = await settleWithin(
				watchSubagentWithRuntime(
					running,
					{
						cleanupNoSessionSessionFile() {},
						async closeRunningSurface() {
							surfaceClosed = true;
						},
						async restartForTimeoutWrapUp() {
							restarts += 1;
						},
						async waitForExit(_surface: string, _signal: AbortSignal, options: { onTick?: (elapsed: number) => void }) {
							if (sidecar) {
								writeSubagentExitSidecar(sessionFile, NEEDS_INPUT);
								options.onTick?.(0);
							}

							return read();
						},
					},
					new AbortController().signal,
				),
				4000,
				`pane child with a question at the soft threshold (${label})`,
			);

			assert.equal(surfaceClosed, true, "the watch closes the pane of the child that asked");
			assert.equal(running.timeoutWrapUp, undefined, "the soft threshold opens no wrap-up window");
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
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess() {},
				},
				new AbortController().signal,
			);

			if (recorded) writeSubagentExitSidecar(sessionFile, recorded);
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
						restartForTimeoutWrapUp: refuseWrapUpRestart,
						cleanupNoSessionSessionFile() {},
						async closeRunningSurface() {},
						async waitForExit() {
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
