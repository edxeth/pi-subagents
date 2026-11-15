import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createHerdrCoreWorkReporter,
	HERDR_CORE_JOBS_LABEL,
	HERDR_CORE_WORK_LABEL,
} from "../../src/mux/herdr-core-work.ts";
import { labelHerdrCoreTerminalAsync } from "../../src/mux/herdr-core.ts";
import { connectWorkReporter } from "../../src/runtime/work-reporting.ts";
import { createTestDir, existsSync, herdrCoreCalls, useOnlyFakeHerdrCore } from "../support/index.ts";

const environment = { HC_TERMINAL_ID: "t4" };

const context = { mode: "tui" };

/** One herdr-core label call: its assignments, joined by a space. */
type Write = { terminal: string; assignment: string };

/** The jobs part of a write that reports no running background commands. */
const noJobs = ` ${HERDR_CORE_JOBS_LABEL}=`;

function recorder(fail: () => boolean = () => false) {
	const writes: Write[] = [];

	return {
		writes,
		label: async (terminal: string, assignments: string[]) => {
			writes.push({ terminal, assignment: assignments.join(" ") });

			if (fail()) throw new Error("herdr-core unavailable");
		},
	};
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

void test("outstanding work is its total, its background part and an expiry on the reporting Pi's own terminal, removed on stop", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5000 });
	const { writes, label } = recorder();
	const reporter = await createHerdrCoreWorkReporter(context, environment, label);

	assert.ok(reporter);
	await reporter.publish(2, 1, 0);
	assert.deepEqual(writes, [{ terminal: "t4", assignment: `${HERDR_CORE_WORK_LABEL}=2:1:35000${noJobs}` }]);
	assert.equal(HERDR_CORE_WORK_LABEL, "pi-subagents.work.v1");
	await reporter.stop();
	assert.deepEqual(writes.at(-1), { terminal: "t4", assignment: `${HERDR_CORE_WORK_LABEL}=${noJobs}` });
	const size = writes.length;
	await reporter.publish(5, 5, 0);
	await reporter.stop();
	assert.equal(writes.length, size, "a stopped reporter writes nothing");
});

void test("a change in background work alone is written", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
	const { writes, label } = recorder();
	const reporter = await createHerdrCoreWorkReporter(context, environment, label);

	assert.ok(reporter);
	await reporter.publish(2, 2, 0);
	await reporter.publish(2, 1, 0);
	await reporter.publish(2, 1, 0);
	assert.deepEqual(
		writes.map((write) => write.assignment),
		[`${HERDR_CORE_WORK_LABEL}=2:2:31000${noJobs}`, `${HERDR_CORE_WORK_LABEL}=2:1:31000${noJobs}`],
	);
	await reporter.stop();
});

void test("a zero count removes the label once and is not renewed", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
	const { writes, label } = recorder();
	const reporter = await createHerdrCoreWorkReporter(context, environment, label);

	assert.ok(reporter);
	await reporter.publish(0, 0, 0);
	assert.deepEqual(
		writes.map((write) => write.assignment),
		[`${HERDR_CORE_WORK_LABEL}=${noJobs}`],
		"the first report clears a label a crashed Pi left on this terminal",
	);
	await reporter.publish(1, 0, 0);
	await reporter.publish(0, 0, 0);
	await reporter.publish(0, 0, 0);
	assert.deepEqual(
		writes.map((write) => write.assignment),
		[
			`${HERDR_CORE_WORK_LABEL}=${noJobs}`,
			`${HERDR_CORE_WORK_LABEL}=1:0:31000${noJobs}`,
			`${HERDR_CORE_WORK_LABEL}=${noJobs}`,
		],
	);
	t.mock.timers.tick(60_000);
	await flush();
	assert.equal(writes.length, 3, "zero has no heartbeat");
	await reporter.stop();
});

void test("the heartbeat renews positive work with a fresh expiry and retries a failed write", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
	let fail = true;
	const { writes, label } = recorder(() => fail);
	const reporter = await createHerdrCoreWorkReporter(context, environment, label);

	assert.ok(reporter);
	await reporter.publish(3, 2, 0);
	assert.equal(writes.length, 1);
	fail = false;
	t.mock.timers.tick(10_000);
	await flush();
	assert.deepEqual(writes.at(-1), { terminal: "t4", assignment: `${HERDR_CORE_WORK_LABEL}=3:2:41000${noJobs}` });
	t.mock.timers.tick(10_000);
	await flush();
	assert.deepEqual(writes.at(-1), { terminal: "t4", assignment: `${HERDR_CORE_WORK_LABEL}=3:2:51000${noJobs}` });
	await reporter.stop();
	const size = writes.length;
	t.mock.timers.tick(60_000);
	await flush();
	assert.equal(writes.length, size, "no heartbeat after stop");
});

void test("running background commands are their count and an expiry in a label of their own, renewed with no running children", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
	const { writes, label } = recorder();
	const reporter = await createHerdrCoreWorkReporter(context, environment, label);

	assert.ok(reporter);
	assert.equal(HERDR_CORE_JOBS_LABEL, "pi-subagents.jobs.v1");
	await reporter.publish(0, 0, 2);
	assert.deepEqual(writes.at(-1), {
		terminal: "t4",
		assignment: `${HERDR_CORE_WORK_LABEL}= ${HERDR_CORE_JOBS_LABEL}=2:31000`,
	});
	t.mock.timers.tick(10_000);
	await flush();
	assert.equal(
		writes.at(-1)?.assignment,
		`${HERDR_CORE_WORK_LABEL}= ${HERDR_CORE_JOBS_LABEL}=2:41000`,
		"jobs alone keep the heartbeat",
	);
	await reporter.publish(1, 0, 2);
	assert.equal(writes.at(-1)?.assignment, `${HERDR_CORE_WORK_LABEL}=1:0:41000 ${HERDR_CORE_JOBS_LABEL}=2:41000`);
	await reporter.publish(0, 0, 0);
	assert.equal(writes.at(-1)?.assignment, `${HERDR_CORE_WORK_LABEL}=${noJobs}`);
	const size = writes.length;
	t.mock.timers.tick(60_000);
	await flush();
	assert.equal(writes.length, size, "no jobs and no children: no heartbeat");
	await reporter.stop();
});

void test("stop drains an in-flight count, then removes the label", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const writes: string[] = [];
	let release: (() => void) | undefined;

	const reporter = await createHerdrCoreWorkReporter(context, environment, async (_terminal, assignments) => {
		const assignment = assignments.join(" ");

		if (assignment !== `${HERDR_CORE_WORK_LABEL}=${noJobs}`) {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		}

		writes.push(assignment);
	});

	assert.ok(reporter);
	const publishing = reporter.publish(1, 1, 0);
	await Promise.resolve();
	assert.ok(release);
	const stopping = reporter.stop();
	release();
	await Promise.all([publishing, stopping]);
	assert.equal(writes.length, 2);
	assert.equal(writes[1], `${HERDR_CORE_WORK_LABEL}=${noJobs}`);
});

for (const [name, mode, patch] of [
	["print", "print", {}],
	["RPC", "rpc", {}],
	["JSON", "json", {}],
	["outside herdr-core", "tui", { HC_TERMINAL_ID: " " }],
	["a headless child inheriting its parent's terminal", "tui", { PI_SUBAGENT_NAME: "scout" }],
	["a child whose surface is another terminal", "tui", { PI_SUBAGENT_NAME: "scout", PI_SUBAGENT_SURFACE: "t9" }],
] as const) {
	void test(`${name} reports nothing`, async () => {
		const reporter = await createHerdrCoreWorkReporter({ mode }, { ...environment, ...patch }, async () =>
			assert.fail("herdr-core must not run"),
		);

		assert.equal(reporter, undefined);
	});
}

void test("an interactive child reports from its own terminal", async () => {
	const { writes, label } = recorder();

	const reporter = await createHerdrCoreWorkReporter(
		context,
		{ HC_TERMINAL_ID: "t9", PI_SUBAGENT_NAME: "scout", PI_SUBAGENT_SURFACE: "t9" },
		label,
	);

	assert.ok(reporter);
	await reporter.publish(1, 1, 0);
	assert.equal(writes[0]?.terminal, "t9");
	await reporter.stop();
});

void test("the label transport calls herdr-core label and names a failure", async () => {
	const dir = createTestDir();
	const logFile = useOnlyFakeHerdrCore(dir);

	await labelHerdrCoreTerminalAsync("t4", [`${HERDR_CORE_WORK_LABEL}=1:2000`]);
	assert.deepEqual(herdrCoreCalls(logFile), [`label t4 ${HERDR_CORE_WORK_LABEL}=1:2000`]);
	process.env.FAKE_HC_LABEL_EXIT = "3";

	try {
		await assert.rejects(
			labelHerdrCoreTerminalAsync("t404", [`${HERDR_CORE_WORK_LABEL}=`]),
			/herdr-core label t404 failed: no terminal t404/,
		);
	} finally {
		delete process.env.FAKE_HC_LABEL_EXIT;
	}
});

const session = { sessionManager: { getSessionFile: () => "parent.jsonl" } };

void test("repeated shutdown callers both await the final clear", async () => {
	let release: (() => void) | undefined;

	const reporter = await createHerdrCoreWorkReporter(context, environment, async () => {
		await new Promise<void>((resolve) => {
			release = resolve;
		});
	});

	assert.ok(reporter);
	const first = reporter.stop();
	await Promise.resolve();
	let stopped = false;

	const second = reporter.stop().then(() => (stopped = true));

	await flush();
	assert.equal(stopped, false, "a second stop must not finish before the clear");
	assert.ok(release);
	release();
	await Promise.all([first, second]);
});

void test("in a herdr-core terminal the default connection labels the terminal", async () => {
	const dir = createTestDir();
	const logFile = useOnlyFakeHerdrCore(dir);
	process.env.HC_TERMINAL_ID = "t4";
	const reporter = await connectWorkReporter({ mode: "tui", ...session });

	assert.ok(reporter);
	await reporter.publish(1, 1, 0);
	await reporter.stop();
	assert.deepEqual(
		herdrCoreCalls(logFile).map((call) => call.replace(/work\.v1=\d+:\d+:\d+ /, "work.v1=<work> ")),
		[`label t4 ${HERDR_CORE_WORK_LABEL}=<work>${noJobs}`, `label t4 ${HERDR_CORE_WORK_LABEL}=${noJobs}`],
	);
});

void test("outside herdr-core, and in any mode but TUI, the default connection starts no CLI", async () => {
	const dir = createTestDir();
	const logFile = useOnlyFakeHerdrCore(dir);

	assert.equal(
		await connectWorkReporter({ mode: "print", ...session }),
		undefined,
		"print mode in a herdr-core terminal",
	);
	delete process.env.HC_TERMINAL_ID;
	assert.equal(await connectWorkReporter({ mode: "tui", ...session }), undefined, "TUI outside herdr-core");
	process.env.HC_TERMINAL_ID = "t1";
	process.env.PATH = "/usr/bin:/bin";
	assert.equal(await connectWorkReporter({ mode: "tui", ...session }), undefined, "no herdr-core binary");
	assert.equal(existsSync(logFile), false, "no herdr-core call");
});
