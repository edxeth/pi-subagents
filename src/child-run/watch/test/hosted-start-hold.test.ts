import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { untilChildSpawns } from "../child-start-wait.ts";
import { assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../../../../test/support/index.ts";

const SOURCE = pathToFileURL(resolve(import.meta.dirname, "..", "..", "..")).href;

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
	parentClosePolicy: "terminate", async: false, autoExit: true, noSession: true, startTime: Date.now(), sessionFile: SESSION_FILE,
	timeoutBudget: { timeoutSeconds: 30 }, timeoutWarnThreshold: 80, timeoutWrapUp: { kind: "timeout", seconds: 30, threshold: 80 },
	launchMetadata: { version: 1, timestamp: new Date().toISOString(), name: "demo", mode: "background", sessionMode: "fork", autoExit: true,
		parentClosePolicy: "terminate", async: false, denyTools: [], spawnBudget: 0, noContextFiles: true, boundarySystemPrompt: true, noSession: true },
}`;

const FIXTURES = {
	resume: `
import { deliverResumedBackground } from "${SOURCE}/resume/resume-delivery.ts";
const running = { parentClosePolicy: "terminate" };
await deliverResumedBackground({ running, sessionFile: \`\${process.env.TMPDIR}/example.jsonl\`, name: "example", invocationMetadata: undefined,
	resumeEnvVars: {}, resumeCwd: undefined, expandedTask: "hello", extensionArgs: [], parityArgs: [], confirmStart: true });
console.log("CONFIRMED", running.hostedTerminal);
running.childProcess.stopWatching();
`,
	restart: `
import { restartSubagentForTimeoutWrapUp } from "${SOURCE}/child-run/timeout/timeout-wrap-up.ts";
import { startTimeoutWrapUpWithinDeadline } from "${SOURCE}/child-run/timeout/timeout-restart.ts";
const SESSION_FILE = \`\${process.env.TMPDIR}/example.jsonl\`;
const running = ${RUNNING};
const started = Date.now();
const parent = new AbortController();
if (process.argv[2] === "abort") setTimeout(() => parent.abort(), 200);
const result = await startTimeoutWrapUpWithinDeadline(running, parent.signal, {
	restart: (current, signal) => restartSubagentForTimeoutWrapUp(current, { getShellReadyDelayMs: () => 0 }, signal),
	stopStarted: async (current) => { console.log("STOPPED_AFTER_MS", Date.now() - started); current.childProcess?.stopWatching(); },
	handedOff: new AbortController().signal,
});
console.log("RESULT", result.kind);
running.childProcess?.stopWatching();
`,
};

function runUnheldParent(testSignal: AbortSignal, fixture: keyof typeof FIXTURES, argument = "") {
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
		signal: testSignal,
		killSignal: "SIGKILL",
	});

	let output = "";
	child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

	return new Promise<{ output: string; code: number | null; elapsedMs: number }>((done, fail) => {
		child.once("error", fail);
		child.once("close", (code) => done({ output, code, elapsedMs: Date.now() - started }));
	});
}

void describe("a parent process that nothing else keeps alive, while a hosted child starts", () => {
	void it("stays alive until a resumed hosted child confirms its start", async (t) => {
		const run = await runUnheldParent(t.signal, "resume");

		assert.match(run.output, /CONFIRMED t7/, run.output);
		assert.equal(run.code, 0);
	});

	void it("stays alive until the report-only restart of a hosted child has started", async (t) => {
		const run = await runUnheldParent(t.signal, "restart");

		assert.match(run.output, /RESULT started/, run.output);
		assert.equal(run.code, 0);
	});

	void it("stops a starting hosted restart as soon as the parent cancels, not at the start timeout", async (t) => {
		const run = await runUnheldParent(t.signal, "restart", "abort");
		const stoppedAfterMs = Number(/STOPPED_AFTER_MS (\d+)/.exec(run.output)?.[1] ?? Number.NaN);

		assert.match(run.output, /RESULT cancelled/, run.output);
		assert.ok(stoppedAfterMs < 4000, `stopped after ${stoppedAfterMs} ms: ${run.output}`);
	});

	void it("keeps hearing a hosted child's error after the caller cancelled the wait, so a failed stop cannot crash the parent", async () => {
		const hostedChild = new EventEmitter();
		const cancel = new AbortController();
		const waiting = untilChildSpawns(hostedChild, cancel.signal);

		cancel.abort(new Error("cancelled"));
		await assert.rejects(waiting, /cancelled/);
		assert.doesNotThrow(() => hostedChild.emit("error", new Error("kill ESRCH")));
	});
});
