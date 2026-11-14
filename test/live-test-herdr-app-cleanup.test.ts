import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { writeExecutable } from "./support/fixtures.ts";

// withHerdrAppSpace (scripts/live-test-herdr-app.mjs) must close the test space it opened in the user's Herdr app and
// release the live window lock on every path out of a scenario. Each case runs the harness in its own Node process
// against fake herdr-core and herdr-app binaries: PATH holds only the fakes, so no real binary is reachable.

const harnessUrl = pathToFileURL(resolve(import.meta.dirname, "..", "scripts", "live-test-herdr-app.mjs")).href;

const RUN_TIMEOUT_MS = 60_000;

/**
 * One fake for both CLIs, keeping the app's spaces and herdr-core's terminals in a state file. `space.new` opens
 * space spa9 with shell terminal t1; `space.close` closes the space and leaves terminals to herdr-core. herdr-core's
 * `ls`, `kill` and `rm` fail (exit 1, hc's error object on stderr) under FAKE_HC_LS_FAIL, FAKE_HC_KILL_FAIL and
 * FAKE_HC_RM_FAIL. Every call is logged as `<cli> <args>`.
 */
function fakeCli(cli: string, stateFile: string, logFile: string): string {
	return `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const cli = ${JSON.stringify(cli)};
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, cli + " " + args.join(" ") + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const save = () => writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
const answer = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const fail = (message) => { process.stderr.write(JSON.stringify({ error: { kind: "internal", message, hint: "x" } }) + "\\n"); process.exit(1); };
if (cli === "herdr-app") {
  const [verb, command] = args;
  if (verb === "status") answer({ space: "spa-before", tab: "tb-before", focused_pane: "pane-before" });
  else if (verb === "ls") answer({ spaces: state.spaces.map((id) => ({ id, tabs: [] })), recent: [] });
  else if (verb === "do" && command === "space.new") {
    state.spaces.push("spa9");
    state.terminals.push({ address: "t1", state: "live" });
    save();
    answer({ space: "spa9", tab: "tb9", terminal: "t1" });
  } else if (verb === "do" && command === "space.close") {
    state.spaces = state.spaces.filter((id) => id !== args[args.indexOf("--id") + 1]);
    save();
    answer({ ok: true });
  } else if (verb === "do") answer({ ok: true });
  else fail("unsupported fake herdr-app command");
} else {
  const [verb, address] = args;
  if (verb === "ls") {
    if (process.env.FAKE_HC_LS_FAIL) fail("ls failed");
    answer({ terminals: state.terminals });
  } else if (verb === "kill") {
    if (process.env.FAKE_HC_KILL_FAIL) fail("kill refused");
    for (const terminal of state.terminals) if (terminal.address === address) terminal.state = "finished";
    save();
  } else if (verb === "rm") {
    if (process.env.FAKE_HC_RM_FAIL) fail("rm refused");
    state.terminals = state.terminals.filter((terminal) => terminal.address !== address);
    save();
  } else fail("unsupported fake herdr-core command");
}
`;
}

const scenarios = {
	throw: `throw new Error("scenario failed");`,
	succeed: `return "done";`,
	hangup: `process.kill(process.pid, "SIGHUP"); await new Promise(() => setInterval(() => {}, 1000));`,
	uncaught: `setTimeout(() => { throw new Error("uncaught boom"); }, 0); await new Promise(() => setInterval(() => {}, 1000));`,
	rejection: `void Promise.reject(new Error("unhandled boom")); await new Promise(() => setInterval(() => {}, 1000));`,
};

interface SpaceRun {
	status: number | null;
	signal: NodeJS.Signals | null;
	output: string;
	calls: string[];
	lockLeft: boolean;
	ctxCleaned: boolean;
}

/** Run withHerdrAppSpace with one scenario body in a fresh Node process on the fakes; `env` sets the fake failures. */
async function runSpace(scenario: keyof typeof scenarios, env: Record<string, string> = {}): Promise<SpaceRun> {
	const scratch = mkdtempSync(join(tmpdir(), "herdr-app-cleanup-"));
	const bin = join(scratch, "bin");
	mkdirSync(bin);
	const stateFile = join(scratch, "state.json");
	const logFile = join(scratch, "calls.log");
	const lockFile = join(scratch, "window.lock");
	const ctxMark = join(scratch, "ctx-cleaned");
	writeFileSync(stateFile, JSON.stringify({ spaces: [], terminals: [] }));
	writeFileSync(logFile, "");
	writeExecutable(bin, "herdr-core", fakeCli("herdr-core", stateFile, logFile));
	writeExecutable(bin, "herdr-app", fakeCli("herdr-app", stateFile, logFile));
	const driver = join(scratch, "driver.mjs");
	writeFileSync(
		driver,
		`import { writeFileSync } from "node:fs";
import { withHerdrAppSpace } from ${JSON.stringify(harnessUrl)};
const ctx = { cleanup: () => writeFileSync(${JSON.stringify(ctxMark)}, "") };
try {
  const value = await withHerdrAppSpace({ script: "cleanup-probe", name: "probe", folder: ${JSON.stringify(scratch)}, ctx }, async () => {
    ${scenarios[scenario]}
  });
  console.log("resolved " + value);
} catch (error) {
  console.log("rejected: " + error.message);
  process.exitCode = 1;
} finally {
  console.log("crash listeners left: " + (process.listenerCount("SIGHUP") + process.listenerCount("uncaughtExceptionMonitor")));
}
`,
	);

	try {
		const child = spawn(process.execPath, [driver], {
			env: { PATH: bin, HOME: scratch, TMPDIR: scratch, PI_SUBAGENT_LIVE_LOCK_PATH: lockFile, ...env },
			stdio: ["ignore", "pipe", "pipe"],
			timeout: RUN_TIMEOUT_MS,
		});

		let output = "";
		child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

		const [status, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((done) =>
			child.on("close", (code, sig) => done([code, sig])),
		);

		return {
			status,
			signal,
			output,
			calls: readFileSync(logFile, "utf8").split("\n").filter(Boolean),
			lockLeft: existsSync(lockFile),
			ctxCleaned: existsSync(ctxMark),
		};
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

const CLOSE_CALL = "herdr-app do space.close --id spa9 --confirmed true";

void describe("live Herdr app space cleanup", { concurrency: true }, () => {
	void it("closes the space and releases the lock when the scenario throws and herdr-core cannot list terminals", async () => {
		const run = await runSpace("throw", { FAKE_HC_LS_FAIL: "1" });

		assert.equal(run.status, 1, run.output);
		assert.match(run.output, /rejected: scenario failed/);
		assert.match(run.output, /crash listeners left: 0/);
		assert.ok(run.calls.includes("herdr-core ls --all --json"), run.calls.join("\n"));
		assert.ok(run.calls.includes(CLOSE_CALL), run.calls.join("\n"));
		assert.equal(run.lockLeft, false, "the live window lock was not released");
	});

	void it("fails the run naming the terminal it could not kill or remove, after closing the space", async () => {
		const run = await runSpace("succeed", { FAKE_HC_KILL_FAIL: "1", FAKE_HC_RM_FAIL: "1" });

		assert.equal(run.status, 1, run.output);
		assert.match(run.output, /rejected: Herdr app cleanup left: terminal t1 is still listed by herdr-core/);
		assert.match(run.output, /crash listeners left: 0/);
		assert.ok(run.calls.includes("herdr-core kill t1"), run.calls.join("\n"));
		assert.ok(run.calls.includes("herdr-core rm t1"), run.calls.join("\n"));
		assert.ok(run.calls.includes(CLOSE_CALL), run.calls.join("\n"));
		assert.equal(run.lockLeft, false, "the live window lock was not released");
	});

	void it("cleans up and still dies of SIGHUP when the terminal running the script hangs up", async () => {
		const run = await runSpace("hangup");

		assert.equal(run.signal, "SIGHUP", run.output);
		assert.ok(run.calls.includes(CLOSE_CALL), run.calls.join("\n"));
		assert.equal(run.lockLeft, false, "the live window lock was not released");
		assert.equal(run.ctxCleaned, true, "the run's temp root was not cleaned up");
	});

	for (const [scenario, message] of [
		["uncaught", "uncaught boom"],
		["rejection", "unhandled boom"],
	] as const) {
		void it(`cleans up and still crashes on an ${scenario === "uncaught" ? "uncaught exception" : "unhandled rejection"}`, async () => {
			const run = await runSpace(scenario);

			assert.equal(run.status, 1, run.output);
			assert.match(run.output, new RegExp(message));
			assert.doesNotMatch(run.output, /resolved|rejected:/);
			assert.ok(run.calls.includes(CLOSE_CALL), run.calls.join("\n"));
			assert.equal(run.lockLeft, false, "the live window lock was not released");
			assert.equal(run.ctxCleaned, true, "the run's temp root was not cleaned up");
		});
	}
});
