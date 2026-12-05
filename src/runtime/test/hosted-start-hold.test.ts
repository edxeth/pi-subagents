import { spawn } from "node:child_process";
import { chmodSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../../../test/support/index.ts";

const RUNTIME = pathToFileURL(resolve(import.meta.dirname, "..")).href;

const RUN_LIMIT_MS = 15_000;

const FAKE_HERDR_CORE = `#!/bin/sh
case "$1" in
run) printf '{"address":"t7"}\\n';;
get) printf '{"address":"t7","state":"live","pid":%s}\\n' "$PPID";;
ls) printf '{"terminals":[]}\\n';;
*) exit 1;;
esac
`;

const RUNNING = `{
	id: "demo", name: "demo", task: "demo", mode: "background", executionState: "running", deliveryState: "detached",
	parentClosePolicy: POLICY, async: false, autoExit: true, noSession: true, startTime: Date.now(), sessionFile: "/tmp/example.jsonl",
	timeoutBudget: { timeoutSeconds: 30 }, timeoutWarnThreshold: 80, timeoutWrapUp: { kind: "timeout", seconds: 30, threshold: 80 },
	launchMetadata: { version: 1, timestamp: new Date().toISOString(), name: "demo", mode: "background", sessionMode: "fork", autoExit: true,
		parentClosePolicy: POLICY, async: false, denyTools: [], spawnBudget: 0, noContextFiles: true, boundarySystemPrompt: true, noSession: true },
}`;

const FIXTURES = {
	resume: `
import { deliverResumedBackground } from "${RUNTIME}/resume-delivery.ts";
const running = { parentClosePolicy: "terminate" };
await deliverResumedBackground({ running, sessionFile: "/tmp/example.jsonl", name: "example", invocationMetadata: undefined,
	resumeEnvVars: {}, resumeCwd: undefined, expandedTask: "hello", extensionArgs: [], parityArgs: [], confirmStart: true });
console.log("CONFIRMED", running.hostedTerminal);
running.childProcess.stopWatching();
`,
	restart: `
import { restartSubagentForTimeoutWrapUp } from "${RUNTIME}/timeout-wrap-up.ts";
import { startTimeoutWrapUpWithinDeadline } from "${RUNTIME}/timeout-restart.ts";
const POLICY = "terminate";
const running = ${RUNNING};
const started = Date.now();
const parent = new AbortController();
if (process.argv[2] === "abort") setTimeout(() => parent.abort(), 200);
const result = await startTimeoutWrapUpWithinDeadline(running, parent.signal, {
	restart: (current, signal) => restartSubagentForTimeoutWrapUp(current, { getShellReadyDelayMs: () => 0 }, signal),
	stopStarted: async (current) => { console.log("STOPPED_AFTER_MS", Date.now() - started); current.childProcess?.stopWatching(); },
});
console.log("RESULT", result.kind);
running.childProcess?.stopWatching();
`,
	shutdown: `
import { EventEmitter } from "node:events";
import { watchBackgroundSubagentWithRuntime } from "${RUNTIME}/background-watch.ts";
import { restartSubagentForTimeoutWrapUp } from "${RUNTIME}/timeout-wrap-up.ts";
import { shutdownSubagentsForParentExitWithRuntime } from "${RUNTIME}/shutdown.ts";
const POLICY = "continue";
const first = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null });
const controller = new AbortController();
const running = { ...${RUNNING}, childProcess: first, abortController: controller };
void watchBackgroundSubagentWithRuntime(running, { cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {},
	restartForTimeoutWrapUp: (current, signal) => restartSubagentForTimeoutWrapUp(current, { getShellReadyDelayMs: () => 0 }, signal) }, controller.signal);
first.emit("exit", 0);
setTimeout(async () => {
	await shutdownSubagentsForParentExitWithRuntime({ runningSubagents: new Map([["demo", running]]), completedSubagentResults: new Map(),
		parentCloseEscalationMs: 10, updateWidget() {}, async closeRunningSurface() {} });
	console.log("SHUTDOWN_DONE hosted:", Boolean(running.hostedTerminal));
}, 300);
`,
};

function runUnheldParent(fixture: keyof typeof FIXTURES, argument = "") {
	const dir = createTestDir();
	const bin = join(dir, "bin");
	const script = join(dir, `${fixture}.mjs`);
	mkdirSync(bin);
	writeFileSync(join(bin, "herdr-core"), FAKE_HERDR_CORE);
	chmodSync(join(bin, "herdr-core"), 0o755);
	writeFileSync(script, FIXTURES[fixture]);
	const started = Date.now();

	const child = spawn(process.execPath, [script, argument], {
		env: { HOME: dir, TMPDIR: dir, HC_TERMINAL_ID: "t1", PATH: `${bin}:${process.env.PATH ?? ""}` },
		stdio: ["ignore", "pipe", "pipe"],
		timeout: RUN_LIMIT_MS,
		killSignal: "SIGKILL",
	});

	let output = "";
	child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

	return new Promise<{ output: string; code: number | null; elapsedMs: number }>((done) => {
		child.once("close", (code) => done({ output, code, elapsedMs: Date.now() - started }));
	});
}

void describe("a parent process that nothing else keeps alive, while a hosted child starts", () => {
	void it("stays alive until a resumed hosted child confirms its start", async () => {
		const run = await runUnheldParent("resume");

		assert.match(run.output, /CONFIRMED t7/, run.output);
		assert.equal(run.code, 0);
	});

	void it("stays alive until the report-only restart of a hosted child has started", async () => {
		const run = await runUnheldParent("restart");

		assert.match(run.output, /RESULT started/, run.output);
		assert.equal(run.code, 0);
	});

	void it("stops a starting hosted restart as soon as the parent cancels, not at the start timeout", async () => {
		const run = await runUnheldParent("restart", "abort");
		const stoppedAfterMs = Number(/STOPPED_AFTER_MS (\d+)/.exec(run.output)?.[1] ?? Number.NaN);

		assert.match(run.output, /RESULT cancelled/, run.output);
		assert.ok(stoppedAfterMs < 2000, `stopped after ${stoppedAfterMs} ms: ${run.output}`);
	});

	void it("exits after a shutdown that leaves a starting hosted child running (parent-close-policy: continue)", async () => {
		const run = await runUnheldParent("shutdown");

		assert.match(run.output, /SHUTDOWN_DONE hosted: true/, run.output);
		assert.equal(run.code, 0, `the parent was still alive after ${run.elapsedMs} ms`);
		assert.ok(run.elapsedMs < 3000, `the parent lived ${run.elapsedMs} ms after its shutdown`);
	});
});
