import assert from "node:assert/strict";
import { test } from "node:test";
import { createHerdrCoreWorkReporter, HERDR_CORE_WORK_LABEL } from "../../src/mux/herdr-core-work.ts";
import { labelHerdrCoreTerminalAsync } from "../../src/mux/herdr-core.ts";
import { getMuxBackend, isHerdrCoreBackendSelected } from "../../src/mux/core.ts";
import { connectWorkReporter } from "../../src/runtime/work-reporting.ts";
import {
	createTestDir,
	existsSync,
	herdrCoreCalls,
	join,
	readFileSync,
	useOnlyFakeHerdrCore,
	writeExecutable,
} from "../support/index.ts";

const environment = { HC_TERMINAL_ID: "t4" };

const context = { mode: "tui" };

type Write = { terminal: string; assignment: string };

function recorder(fail: () => boolean = () => false) {
	const writes: Write[] = [];

	return {
		writes,
		label: async (terminal: string, assignment: string) => {
			writes.push({ terminal, assignment });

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
	await reporter.publish(2, 1);
	assert.deepEqual(writes, [{ terminal: "t4", assignment: `${HERDR_CORE_WORK_LABEL}=2:1:35000` }]);
	assert.equal(HERDR_CORE_WORK_LABEL, "pi-subagents.work.v1");
	await reporter.stop();
	assert.deepEqual(writes.at(-1), { terminal: "t4", assignment: `${HERDR_CORE_WORK_LABEL}=` });
	const size = writes.length;
	await reporter.publish(5, 5);
	await reporter.stop();
	assert.equal(writes.length, size, "a stopped reporter writes nothing");
});

void test("a change in background work alone is written", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
	const { writes, label } = recorder();
	const reporter = await createHerdrCoreWorkReporter(context, environment, label);

	assert.ok(reporter);
	await reporter.publish(2, 2);
	await reporter.publish(2, 1);
	await reporter.publish(2, 1);
	assert.deepEqual(
		writes.map((write) => write.assignment),
		[`${HERDR_CORE_WORK_LABEL}=2:2:31000`, `${HERDR_CORE_WORK_LABEL}=2:1:31000`],
	);
	await reporter.stop();
});

void test("a zero count removes the label once and is not renewed", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
	const { writes, label } = recorder();
	const reporter = await createHerdrCoreWorkReporter(context, environment, label);

	assert.ok(reporter);
	await reporter.publish(0, 0);
	assert.deepEqual(
		writes.map((write) => write.assignment),
		[`${HERDR_CORE_WORK_LABEL}=`],
		"the first report clears a label a crashed Pi left on this terminal",
	);
	await reporter.publish(1, 0);
	await reporter.publish(0, 0);
	await reporter.publish(0, 0);
	assert.deepEqual(
		writes.map((write) => write.assignment),
		[`${HERDR_CORE_WORK_LABEL}=`, `${HERDR_CORE_WORK_LABEL}=1:0:31000`, `${HERDR_CORE_WORK_LABEL}=`],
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
	await reporter.publish(3, 2);
	assert.equal(writes.length, 1);
	fail = false;
	t.mock.timers.tick(10_000);
	await flush();
	assert.deepEqual(writes.at(-1), { terminal: "t4", assignment: `${HERDR_CORE_WORK_LABEL}=3:2:41000` });
	t.mock.timers.tick(10_000);
	await flush();
	assert.deepEqual(writes.at(-1), { terminal: "t4", assignment: `${HERDR_CORE_WORK_LABEL}=3:2:51000` });
	await reporter.stop();
	const size = writes.length;
	t.mock.timers.tick(60_000);
	await flush();
	assert.equal(writes.length, size, "no heartbeat after stop");
});

void test("stop drains an in-flight count, then removes the label", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const writes: string[] = [];
	let release: (() => void) | undefined;

	const reporter = await createHerdrCoreWorkReporter(context, environment, async (_terminal, assignment) => {
		if (assignment !== `${HERDR_CORE_WORK_LABEL}=`) {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		}

		writes.push(assignment);
	});

	assert.ok(reporter);
	const publishing = reporter.publish(1, 1);
	await Promise.resolve();
	assert.ok(release);
	const stopping = reporter.stop();
	release();
	await Promise.all([publishing, stopping]);
	assert.equal(writes.length, 2);
	assert.equal(writes[1], `${HERDR_CORE_WORK_LABEL}=`);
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
	await reporter.publish(1, 1);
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

// A fake Herdr TUI CLI that records each start and answers only after `seconds`.
function writeSlowHerdr(dir: string, seconds: number): string {
	const log = join(dir, "herdr.log");

	writeExecutable(dir, "herdr", `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nsleep ${seconds}\nexit 1\n`);

	return log;
}

const herdrStarts = (log: string) => {
	try {
		return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
	} catch {
		return [];
	}
};

const session = { sessionManager: { getSessionFile: () => "parent.jsonl" } };

void test("in a herdr-core terminal the default connection labels the terminal without probing Herdr TUI", async () => {
	const dir = createTestDir();
	const logFile = useOnlyFakeHerdrCore(dir);
	const herdrLog = writeSlowHerdr(dir, 5);
	process.env.HC_TERMINAL_ID = "t4";
	const started = Date.now();
	const reporter = await connectWorkReporter({ mode: "tui", ...session });

	assert.ok(Date.now() - started < 2000, "a stalled herdr CLI must not delay the connection");
	assert.ok(reporter);
	await reporter.publish(1, 1);
	await reporter.stop();
	assert.deepEqual(
		herdrCoreCalls(logFile).map((call) => call.replace(/=\d+:\d+:\d+$/, "=<work>")),
		[`label t4 ${HERDR_CORE_WORK_LABEL}=<work>`, `label t4 ${HERDR_CORE_WORK_LABEL}=`],
	);
	assert.deepEqual(herdrStarts(herdrLog), []);
});

void test("outside herdr-core, and in any mode but TUI, the default connection starts no CLI", async () => {
	const dir = createTestDir();
	const logFile = useOnlyFakeHerdrCore(dir);
	const herdrLog = writeSlowHerdr(dir, 5);
	const started = Date.now();

	assert.equal(
		await connectWorkReporter({ mode: "print", ...session }),
		undefined,
		"print mode in a herdr-core terminal",
	);
	delete process.env.HC_TERMINAL_ID;
	assert.equal(await connectWorkReporter({ mode: "tui", ...session }), undefined, "TUI outside any Herdr pane");
	assert.ok(Date.now() - started < 2000);
	assert.deepEqual(herdrStarts(herdrLog), []);
	assert.equal(existsSync(logFile), false, "no herdr-core call");
});

void test("the herdr-core choice matches getMuxBackend wherever no Herdr TUI pane competes", () => {
	const dir = createTestDir();
	useOnlyFakeHerdrCore(dir);
	writeExecutable(dir, "herdr", "#!/bin/sh\nexit 1\n");
	// Other multiplexers' CLIs, for the cases where one is installed.
	const toolsDir = createTestDir();
	writeExecutable(toolsDir, "tmux", "#!/bin/sh\nexit 0\n");
	writeExecutable(toolsDir, "wezterm", "#!/bin/sh\nexit 0\n");
	const basePath = process.env.PATH;

	for (const [name, patch, installed] of [
		["herdr-core terminal", {}, false],
		["preference herdr", { PI_SUBAGENT_MUX: "herdr" }, false],
		["preference herdr-core", { PI_SUBAGENT_MUX: "herdr-core" }, false],
		["preference tmux", { PI_SUBAGENT_MUX: "tmux", TMUX: "/tmp/tmux-1/default,1,0" }, true],
		["tmux inside herdr-core", { TMUX: "/tmp/tmux-1/default,1,0" }, true],
		["tmux variable without tmux", { TMUX: "/tmp/tmux-1/default,1,0" }, false],
		["wezterm inside herdr-core", { WEZTERM_UNIX_SOCKET: "/tmp/wezterm-1/gui-sock" }, true],
		["wezterm variable without wezterm", { WEZTERM_UNIX_SOCKET: "/tmp/wezterm-1/gui-sock" }, false],
		["no herdr-core terminal", { HC_TERMINAL_ID: "" }, false],
		[
			"Herdr pane variables passed down by the server",
			{ HERDR_ENV: "1", HERDR_PANE_ID: "wGY:p1", TERM_PROGRAM: "ghostty" },
			false,
		],
	] as const) {
		// Only the fakes on PATH: a tmux or wezterm installed on the machine would turn a "without" case into a "with" one.
		process.env.PATH = installed ? `${toolsDir}:${dir}` : dir;
		process.env.HC_TERMINAL_ID = "t1";
		delete process.env.PI_SUBAGENT_MUX;
		delete process.env.TMUX;
		delete process.env.WEZTERM_UNIX_SOCKET;
		delete process.env.HERDR_ENV;
		delete process.env.HERDR_PANE_ID;
		delete process.env.TERM_PROGRAM;
		Object.assign(process.env, patch);
		// The command probe caches per PATH, so each case's PATH is probed afresh.
		assert.equal(isHerdrCoreBackendSelected(), getMuxBackend() === "herdr-core", name);
	}

	process.env.PATH = basePath;
	delete process.env.TMUX;
	delete process.env.WEZTERM_UNIX_SOCKET;
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_PANE_ID;
	delete process.env.TERM_PROGRAM;
});
