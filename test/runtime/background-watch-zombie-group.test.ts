import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import { createProcessGroupInspector } from "../../src/runtime/process-group-liveness.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { RunningSubagent, SubagentResult, SubagentTimeoutBudget } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createDeferred,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
	sleep,
} from "../support/index.ts";

/**
 * A process group whose only members are zombies, as a Pi child leaves behind
 * when its kernel subprocess exits and the reparent target never reaps it.
 *
 * The parent below stays alive and blocks its event loop, so libuv never reaps
 * the detached child it spawned: that child exits at once and stays defunct.
 * `detached` makes the child its own group leader, so its pid is the group id
 * and the parent sits in a different group. The kernel still reports the group
 * to `kill(-pgid, 0)`, which is what fooled the watcher.
 */
const ZOMBIE_PARENT_SOURCE = `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const zombie = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
writeSync(1, zombie.pid + "\\n");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
`;

const dirs: string[] = [];

const cleanupPids: number[] = [];

const cleanupGroups: number[] = [];

function readStat(pid: number): string {
	try {
		return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
	} catch {
		return "";
	}
}

async function spawnZombieOnlyGroup(): Promise<number> {
	const parent = spawn(process.execPath, ["-e", ZOMBIE_PARENT_SOURCE], { stdio: ["ignore", "pipe", "ignore"] });
	const parentPid = parent.pid;

	if (parentPid === undefined) throw new Error("The zombie parent did not start.");
	cleanupPids.push(parentPid);
	let output = "";

	const zombiePid = await new Promise<number>((resolve, reject) => {
		parent.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();

			if (output.includes("\n")) resolve(Number(output.trim()));
		});
		parent.once("error", reject);
	});

	for (let attempt = 0; attempt < 200 && !readStat(zombiePid).startsWith("Z"); attempt += 1) {
		// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: ps is re-read after each delay.
		await sleep(25);
	}

	assert.ok(
		readStat(zombiePid).startsWith("Z"),
		`pid ${zombiePid} should be a zombie, ps says "${readStat(zombiePid)}"`,
	);

	return zombiePid;
}

function spawnLiveGroup(): number {
	const proc = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	proc.unref();

	if (proc.pid === undefined) throw new Error("The live group did not start.");
	cleanupGroups.push(proc.pid);

	return proc.pid;
}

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

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function childWithPid(pid: number): ChildProcess {
	const child = new ChildProcess();
	Object.defineProperty(child, "pid", { value: pid });

	return child;
}

function makeRunning(
	sessionFile: string,
	childProcess: ChildProcess,
	timeoutBudget: SubagentTimeoutBudget,
	overrides: Partial<RunningSubagent> = {},
): RunningSubagent {
	return {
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
		timeoutBudget,
		childProcess,
		...overrides,
	};
}

interface WatchRun {
	result: SubagentResult;
	signals: NodeJS.Signals[];
	restarts: number;
}

/** Kill grace for watchers whose result does not depend on how long a `ps` scan takes. */
const FAST_KILL_ESCALATION_MS = 200;

/**
 * Runs the watcher against a Pi-like child: SIGTERM makes it publish its
 * `done` sidecar and exit 143, while its kernel group stays as given.
 */
async function watchKilledChild(
	groupPid: number,
	timeoutBudget: SubagentTimeoutBudget,
	overrides: Partial<RunningSubagent>,
	options: {
		readProcessTable?: () => Promise<string>;
		settleMs: number;
		killEscalationMs?: number;
		onSignal?: (signal: NodeJS.Signals) => void;
	},
): Promise<WatchRun> {
	const sessionFile = makeSession();
	const child = childWithPid(groupPid);
	const wrapUpChild = new ChildProcess();
	const signals: NodeJS.Signals[] = [];
	let restarts = 0;
	const running = makeRunning(sessionFile, child, timeoutBudget, overrides);

	const result = await settleWithin(
		watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(current, signal) {
					signals.push(signal);
					options.onSignal?.(signal);

					if (current.childProcess === child && signal === "SIGTERM") {
						writeSubagentExitSidecar(sessionFile, { type: "done" });
						child.emit("exit", 143);
					}
				},
				async restartForTimeoutWrapUp(current) {
					restarts += 1;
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
			{
				timeoutKillEscalationMs: options.killEscalationMs ?? FAST_KILL_ESCALATION_MS,
				readProcessTable: options.readProcessTable,
			},
		),
		options.settleMs,
		"watcher over a killed child",
	);

	return { result, signals, restarts };
}

const PS_IS_MISSING = () => Promise.reject(Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" }));

void describe("background watcher over a process group that holds only zombies", () => {
	afterEach(() => {
		for (const pid of cleanupPids.splice(0)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}

		for (const pid of cleanupGroups.splice(0)) {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {}
		}

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("tells a real zombie-only group from a live one with the real ps", async () => {
		const inspector = createProcessGroupInspector();
		const zombieGroup = await spawnZombieOnlyGroup();

		assert.equal(inspector.groupExists(zombieGroup), true, "the kernel still reports the zombie group");
		assert.equal(await inspector.mayHaveLiveMembers(zombieGroup), false);
		assert.equal(await inspector.mayHaveLiveMembers(spawnLiveGroup()), true);
	});

	void it("delivers the hard-timeout result instead of waiting on a defunct kernel", async () => {
		const zombieGroup = await spawnZombieOnlyGroup();

		// The real `ps` scan spawns a process over the whole process table, so how
		// long it takes depends on machine load. The kill grace is a mandatory
		// SIGKILL deadline for a group not yet proven stopped, so a slow scan may
		// legitimately add that one SIGKILL. The contract under test is the
		// delivered result: the timeout verdict, with the zombie group confirmed.
		const { result, signals } = await watchKilledChild(zombieGroup, { timeoutSeconds: 1 }, {}, { settleMs: 6000 });

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timedOutAfter, 1);
		assert.equal(result.exitCode, 143);
		assert.equal(result.timeoutKillFailed, undefined, "a group of zombies is confirmed stopped");
		assert.match(signals.join(","), /^SIGTERM(,SIGKILL)?$/);
	});

	void it("sends no signal after SIGTERM when the scan proves the zombie group stopped within the kill grace", async () => {
		const zombieGroup = await spawnZombieOnlyGroup();

		const { result, signals } = await watchKilledChild(
			zombieGroup,
			{ timeoutSeconds: 1 },
			{},
			{ readProcessTable: () => Promise.resolve(` ${zombieGroup} Z\n`), settleMs: 6000 },
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, undefined);
		assert.deepEqual(signals, ["SIGTERM"], "a signal after the group is proven stopped could hit a reused group id");
	});

	void it("escalates to SIGKILL when the scan answers after the grace, then reports the confirmed stop", async () => {
		const zombieGroup = await spawnZombieOnlyGroup();
		const scan = createDeferred<string>();

		const { result, signals } = await watchKilledChild(
			zombieGroup,
			{ timeoutSeconds: 1 },
			{},
			{
				readProcessTable: () => scan.promise,
				// The table is read only after the escalation has fired: a slow `ps`.
				onSignal(signal) {
					if (signal === "SIGKILL") scan.resolve(` ${zombieGroup} Z\n`);
				},
				settleMs: 6000,
			},
		);

		assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.exitCode, 143);
		assert.equal(result.timeoutKillFailed, undefined, "the late scan still confirms the stop");
	});

	void it("starts the wrap-up continuation after the interrupted child leaves a defunct kernel", async () => {
		const zombieGroup = await spawnZombieOnlyGroup();

		const { result, restarts } = await watchKilledChild(
			zombieGroup,
			{ timeoutSeconds: 4 },
			{ timeoutWarnThreshold: 25 },
			{ settleMs: 5000 },
		);

		assert.equal(restarts, 1);
		assert.equal(result.timedOut, undefined);
		assert.equal(result.summary, "Wrap-up report.");
		assert.deepEqual(result.timeoutWrapUp, { kind: "timeout", seconds: 4, threshold: 25 });
	});

	void it("reports an unconfirmed kill instead of hanging when ps is missing", async () => {
		const zombieGroup = await spawnZombieOnlyGroup();

		const { result, signals } = await watchKilledChild(
			zombieGroup,
			{ timeoutSeconds: 1 },
			{},
			{ readProcessTable: PS_IS_MISSING, settleMs: 5000 },
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true, "Node alone cannot show the group is finished");
		assert.ok(signals.includes("SIGKILL"), "an unconfirmed group is still escalated");
	});

	void it("starts no wrap-up beside a group it could not confirm stopped", async () => {
		const zombieGroup = await spawnZombieOnlyGroup();

		const { result, restarts } = await watchKilledChild(
			zombieGroup,
			{ timeoutSeconds: 4 },
			{ timeoutWarnThreshold: 25 },
			{ readProcessTable: PS_IS_MISSING, settleMs: 6000 },
		);

		assert.equal(restarts, 0);
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /could not be confirmed stopped/);
	});

	void it("keeps waiting while a live member shares the group, then reports the failed kill", async () => {
		const liveGroup = spawnLiveGroup();
		const sessionFile = makeSession();
		const child = childWithPid(liveGroup);
		const running = makeRunning(sessionFile, child, { timeoutSeconds: 1 });
		const signals: NodeJS.Signals[] = [];
		let settled = false;

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					signals.push(signal);

					// The leader exits on SIGTERM. The sleeping member ignores this stub's signals.
					if (signal === "SIGTERM") child.emit("exit", 143);
				},
			},
			new AbortController().signal,
			{ timeoutKillEscalationMs: 300 },
		).then((result) => {
			settled = true;

			return result;
		});

		await sleep(1500);
		assert.equal(settled, false, "a live member must hold the result back until the kill is confirmed");

		const result = await settleWithin(resultPromise, 4000, "live member after SIGKILL escalation");
		assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true);
	});
});
