// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./support/index.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, type TestContext } from "node:test";
import { writeExecutable } from "./support/fixture-kit.ts";

const harnessUrl = pathToFileURL(resolve(import.meta.dirname, "..", "scripts", "live-test-herdr-app.mjs")).href;

const teardownUrl = pathToFileURL(resolve(import.meta.dirname, "..", "scripts", "live-test-teardown.mjs")).href;

function findPs() {
	const dir = (process.env.PATH ?? "").split(delimiter).find((entry) => entry && existsSync(join(entry, "ps")));

	if (!dir) throw new Error(`no ps on PATH ${process.env.PATH}`);

	return join(dir, "ps");
}

function fakeCli(cli: string, stateFile: string, logFile: string) {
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
  } else if (verb === "read") answer({ text: "$ " });
  else fail("unsupported fake herdr-core command");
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

async function runSpace(
	t: TestContext,
	scenario: keyof typeof scenarios,
	env: Record<string, string> = {},
	{
		rootTeardown = false,
		missing,
		heldLock = false,
	}: { rootTeardown?: boolean; missing?: "herdr-core" | "herdr-app"; heldLock?: boolean } = {},
) {
	const scratch = mkdtempSync(join(tmpdir(), "herdr-app-cleanup-"));
	const bin = join(scratch, "bin");
	mkdirSync(bin);
	const stateFile = join(scratch, "state.json");
	const logFile = join(scratch, "calls.log");
	const lockFile = join(scratch, "window.lock");
	const ctxLog = join(scratch, "ctx-cleanups.log");
	const rootLog = join(scratch, "root-removals.log");
	const tmpRoot = join(scratch, "root");
	writeFileSync(stateFile, JSON.stringify({ spaces: [], terminals: [] }));
	writeFileSync(logFile, "");
	writeFileSync(ctxLog, "");
	writeFileSync(rootLog, "");

	for (const cli of ["herdr-core", "herdr-app"]) {
		if (cli !== missing) writeExecutable(bin, cli, fakeCli(cli, stateFile, logFile));
	}

	if (heldLock) writeFileSync(lockFile, JSON.stringify({ pid: process.pid, script: "other-live-script" }));
	symlinkSync(findPs(), join(bin, "ps"));
	const driver = join(scratch, "driver.mjs");

	const rootTeardownSetup = rootTeardown
		? `const { createRootTeardown } = await import(${JSON.stringify(teardownUrl)});
mkdirSync(join(${JSON.stringify(tmpRoot)}, "agent"), { recursive: true });
createRootTeardown({
  tmpRoot: ${JSON.stringify(tmpRoot)},
  configDir: join(${JSON.stringify(tmpRoot)}, "agent"),
  removeRoot: () => {
    appendFileSync(${JSON.stringify(rootLog)}, "removed\\n");
    rmSync(${JSON.stringify(tmpRoot)}, { recursive: true, force: true });
  },
});`
		: "";

	writeFileSync(
		driver,
		`import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withHerdrAppSpace } from ${JSON.stringify(harnessUrl)};
${rootTeardownSetup}
const ctx = { cleanup: () => appendFileSync(${JSON.stringify(ctxLog)}, "cleaned\\n") };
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
			signal: t.signal,
		});

		let output = "";
		child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

		const [status, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((done, fail) => {
			child.on("error", fail);
			child.on("close", (code, sig) => done([code, sig]));
		});

		return {
			status,
			signal,
			output,
			calls: readFileSync(logFile, "utf8").split("\n").filter(Boolean),
			lockLeft: existsSync(lockFile),
			ctxCleanups: lineCount(ctxLog),
			rootRemovals: lineCount(rootLog),
			rootLeft: existsSync(tmpRoot),
		};
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

const lineCount = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).length;

const CLOSE_CALL = "herdr-app do space.close --id spa9 --confirmed true";

void describe("live Herdr app space cleanup", { concurrency: true }, () => {
	void it("closes the space and releases the lock when the scenario throws and herdr-core cannot list terminals", async (t) => {
		const run = await runSpace(t, "throw", { FAKE_HC_LS_FAIL: "1" });

		assert.equal(run.status, 1, run.output);
		assert.match(run.output, /rejected: scenario failed/);
		assert.match(run.output, /crash listeners left: 0/);
		assert.ok(run.calls.includes("herdr-core ls --all --json"), run.calls.join("\n"));
		assert.ok(run.calls.includes(CLOSE_CALL), run.calls.join("\n"));
		assert.equal(run.lockLeft, false, "the live window lock was not released");
	});

	void it("fails the run naming the terminal it could not kill or remove, after closing the space", async (t) => {
		const run = await runSpace(t, "succeed", { FAKE_HC_KILL_FAIL: "1", FAKE_HC_RM_FAIL: "1" });

		assert.equal(run.status, 1, run.output);
		assert.match(run.output, /rejected: Herdr app cleanup left: terminal t1 is still listed by herdr-core/);
		assert.match(run.output, /crash listeners left: 0/);
		assert.ok(run.calls.includes("herdr-core kill t1"), run.calls.join("\n"));
		assert.ok(run.calls.includes("herdr-core rm t1"), run.calls.join("\n"));
		assert.ok(run.calls.includes(CLOSE_CALL), run.calls.join("\n"));
		assert.equal(run.lockLeft, false, "the live window lock was not released");
	});

	void it("cleans up and still dies of SIGHUP when the terminal running the script hangs up", async (t) => {
		const run = await runSpace(t, "hangup");

		assert.equal(run.signal, "SIGHUP", run.output);
		assert.ok(run.calls.includes(CLOSE_CALL), run.calls.join("\n"));
		assert.equal(run.lockLeft, false, "the live window lock was not released");
		assert.equal(run.ctxCleanups, 1, "the run's temp root was not cleaned up exactly once");
	});

	void it("runs the space cleanup and the root teardown once each on one SIGHUP and still dies of SIGHUP", async (t) => {
		const run = await runSpace(t, "hangup", {}, { rootTeardown: true });

		assert.equal(run.signal, "SIGHUP", `status ${run.status}: ${run.output}`);
		assert.equal(run.calls.filter((call) => call === CLOSE_CALL).length, 1, run.calls.join("\n"));
		assert.equal(run.lockLeft, false, "the live window lock was not released");
		assert.equal(run.ctxCleanups, 1, run.output);
		assert.equal(run.rootRemovals, 1, run.output);
		assert.equal(run.rootLeft, false, "the temp root with its credential copies was left behind");
	});

	for (const missing of ["herdr-core", "herdr-app"] as const) {
		void it(`stops before the lock and any Herdr call when ${missing} is not on PATH`, async (t) => {
			const run = await runSpace(t, "succeed", {}, { missing, heldLock: true });

			assert.equal(run.status, 1, run.output);
			assert.match(
				run.output,
				new RegExp(`rejected: .*requires the Herdr app: herdr-core and herdr-app on PATH \\(missing: ${missing}\\)`),
			);
			assert.deepEqual(run.calls, []);
			assert.equal(run.lockLeft, true, "the other script's lock was touched");
			assert.equal(run.ctxCleanups, 0, run.output);
		});
	}

	for (const [scenario, message] of [
		["uncaught", "uncaught boom"],
		["rejection", "unhandled boom"],
	] as const) {
		void it(`cleans up and still crashes on an ${scenario === "uncaught" ? "uncaught exception" : "unhandled rejection"}`, async (t) => {
			const run = await runSpace(t, scenario);

			assert.equal(run.status, 1, run.output);
			assert.match(run.output, new RegExp(message));
			assert.doesNotMatch(run.output, /resolved|rejected:/);
			assert.ok(run.calls.includes(CLOSE_CALL), run.calls.join("\n"));
			assert.equal(run.lockLeft, false, "the live window lock was not released");
			assert.equal(run.ctxCleanups, 1, "the run's temp root was not cleaned up exactly once");
		});
	}
});
