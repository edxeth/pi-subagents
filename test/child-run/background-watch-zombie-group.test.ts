import { ChildProcess, execFile, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { createProcessGroupInspector, type ProcessProbe } from "../../src/process/process-group-liveness.ts";
import type { ProcessTableReader } from "../../src/process/process-table.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { ChildWithPid } from "../support/child-with-pid.ts";
import { FAKE_GROUP_PID, GROUP_NEVER_ENDS, PS_IS_MISSING, ZOMBIES_ONLY_TABLE } from "../support/fake-process-group.ts";
import { afterEach, assert, createDeferred, createSessionFile, createTestDir, describe, it } from "../support/index.ts";
import { killFixtureGroups, startSleeperGroup } from "../support/process-groups.ts";
import { mockWatchClock } from "../support/watch-clock.ts";

const ZOMBIE_PARENT_SOURCE = `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const zombie = spawn("true", [], { detached: true, stdio: "ignore" });
writeSync(1, zombie.pid + "\\n");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
`;

const KILL_ESCALATION_MS = 200;

const runFile = promisify(execFile);

// WARNING: the runtime gives ps 2 s, which a loaded machine can spend before ps starts; these tests are about what ps prints.
const readTableWithPs: ProcessTableReader = async (args) => (await runFile("ps", [...args])).stdout;

async function startZombieOnlyGroup(t: TestContext) {
	const parent = spawn(process.execPath, ["-e", ZOMBIE_PARENT_SOURCE], { stdio: ["ignore", "pipe", "ignore"] });
	t.after(() => parent.kill("SIGKILL"));

	const zombiePid = await new Promise<number>((resolve, reject) => {
		let output = "";
		parent.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();

			if (output.includes("\n")) resolve(Number(output.trim()));
		});
		parent.once("error", reject);
	});

	let stat = "";

	while (!stat.startsWith("Z")) {
		// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: the zombie's parent reports no end, so ps is read again until it shows one.
		stat = (await readTableWithPs(["-o", "stat=", "-p", String(zombiePid)])).trim();
	}

	return zombiePid;
}

interface KilledChildOptions {
	groupPid?: number;
	timeoutWarnThreshold?: number;
	processProbe?: ProcessProbe;
	readProcessTable: ProcessTableReader;
	onSignal?: (signal: NodeJS.Signals) => void;
}

function watchTimedOutChild({
	groupPid = FAKE_GROUP_PID,
	timeoutWarnThreshold,
	onSignal,
	...group
}: KilledChildOptions) {
	const sessionFile = createSessionFile(createTestDir(), [{ type: "session", id: "sess", version: 3 }]);
	const child = new ChildWithPid(groupPid);
	const wrapUpChild = new ChildProcess();
	const signals: NodeJS.Signals[] = [];
	const run = { signals, restarts: 0 };

	const running: RunningSubagent = {
		id: "zombie-child",
		name: "zombie-child",
		task: "Run a notebook kernel",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		timeoutBudget: { timeoutSeconds: 4 },
		timeoutWarnThreshold,
		childProcess: child,
	};

	const watching = watchBackgroundSubagentWithRuntime(
		running,
		{
			terminateBackgroundChildProcess(current, signal) {
				signals.push(signal);
				onSignal?.(signal);

				if (current.childProcess === child && signal === "SIGTERM") {
					writeSubagentExitSidecar(sessionFile, { type: "done" });
					child.emit("exit", 143);
				}
			},
			async restartForTimeoutWrapUp(current) {
				run.restarts += 1;
				current.childProcess = wrapUpChild;
				appendFileSync(
					sessionFile,
					`${JSON.stringify({ type: "message", id: "wrap-up", message: { role: "assistant", content: [{ type: "text", text: "Wrap-up report." }] } })}\n`,
				);
				writeSubagentExitSidecar(sessionFile, { type: "done" });
				setTimeout(() => wrapUpChild.emit("exit", 0), 10);
			},
		},
		new AbortController().signal,
		{ timeoutKillEscalationMs: KILL_ESCALATION_MS, ...group },
	);

	return { run, watching };
}

void describe("background watcher over a process group that holds only zombies", () => {
	afterEach(() => killFixtureGroups());

	void it("tells a real zombie-only group from a live one by what the real ps prints", async (t) => {
		const inspector = createProcessGroupInspector({ readProcessTable: readTableWithPs });
		const zombieGroup = await startZombieOnlyGroup(t);

		assert.equal(inspector.groupExists(zombieGroup), true, "the kernel still reports the zombie group");
		assert.equal(await inspector.mayHaveLiveMembers(zombieGroup), false);
		assert.equal(await inspector.mayHaveLiveMembers(startSleeperGroup().pgid), true);
	});

	void it("delivers the hard-timeout result once the real ps shows a defunct kernel, and signals its group only once", async (t) => {
		const groupPid = await startZombieOnlyGroup(t);
		const clock = mockWatchClock(t);
		let scan: Promise<string> | undefined;

		const { run, watching } = watchTimedOutChild({
			groupPid,
			readProcessTable: (args) => (scan = readTableWithPs(args)),
		});

		await clock.until(() => scan !== undefined, 4100, "the scan of the killed group");
		await scan;
		const result = await clock.settle(watching, KILL_ESCALATION_MS / 2, "the killed child");

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timedOutAfter, 4);
		assert.equal(result.exitCode, 143);
		assert.equal(result.timeoutKillFailed, undefined, "a group of zombies is confirmed stopped");
		await clock.advance(2 * KILL_ESCALATION_MS);
		assert.deepEqual(run.signals, ["SIGTERM"], "a signal after the proven stop could hit a reused group id");
	});

	void it("escalates to SIGKILL when the scan answers after the grace, then reports the confirmed stop", async (t) => {
		const clock = mockWatchClock(t);
		const scan = createDeferred<string>();

		const { run, watching } = watchTimedOutChild({
			processProbe: GROUP_NEVER_ENDS,
			readProcessTable: () => scan.promise,
			onSignal(signal) {
				if (signal === "SIGKILL") scan.resolve(ZOMBIES_ONLY_TABLE);
			},
		});

		const result = await clock.settle(watching, 6000, "the killed child");

		assert.deepEqual(run.signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.exitCode, 143);
		assert.equal(result.timeoutKillFailed, undefined, "the late scan still confirms the stop");
	});

	void it("starts the wrap-up continuation after the interrupted child leaves a defunct kernel", async (t) => {
		const clock = mockWatchClock(t);

		const { run, watching } = watchTimedOutChild({
			timeoutWarnThreshold: 25,
			processProbe: GROUP_NEVER_ENDS,
			readProcessTable: async () => ZOMBIES_ONLY_TABLE,
		});

		const result = await clock.settle(watching, 4000, "the wrap-up");

		assert.equal(run.restarts, 1);
		assert.equal(result.timedOut, undefined);
		assert.equal(result.summary, "Wrap-up report.");
		assert.deepEqual(result.timeoutWrapUp, { kind: "timeout", seconds: 4, threshold: 25 });
	});

	void it("starts no wrap-up beside a group it could not confirm stopped", async (t) => {
		const clock = mockWatchClock(t);

		const { run, watching } = watchTimedOutChild({
			timeoutWarnThreshold: 25,
			processProbe: GROUP_NEVER_ENDS,
			readProcessTable: PS_IS_MISSING,
		});

		const result = await clock.settle(watching, 6000, "the interrupted child");

		assert.equal(run.restarts, 0);
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /could not be confirmed stopped/);
	});

	void it("keeps waiting while a live member shares the group, then reports the failed kill", async (t) => {
		const clock = mockWatchClock(t);
		let settled = false;

		const { run, watching } = watchTimedOutChild({
			processProbe: GROUP_NEVER_ENDS,
			readProcessTable: async () => `${ZOMBIES_ONLY_TABLE} ${FAKE_GROUP_PID} S\n`,
		});

		void watching.then(() => (settled = true));

		await clock.until(() => run.signals.includes("SIGKILL"), 5000, "the SIGKILL escalation");
		assert.equal(settled, false, "a live member must hold the result back until the kill is confirmed");

		const result = await clock.settle(watching, 1500, "live member after SIGKILL escalation");
		assert.deepEqual(run.signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true);
	});
});
