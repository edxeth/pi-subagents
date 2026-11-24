import { spawnSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const OXLINT_BIN = join(REPO_ROOT, "node_modules", ".bin", "oxlint");

const PLUGIN = join(REPO_ROOT, "tools", "oxlint", "test-honesty", "index.ts");

const LANDMINES = join(REPO_ROOT, "node_modules", "@interfere", "landmines", "dist", "plugin.mjs");

const RULES = ["no-replaced-dependencies", "no-fixed-sleep-anywhere", "no-test-time-limits"];

type OxlintReport = { diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[] };

function expectedFindings(files: Record<string, string>) {
	return Object.entries(files)
		.flatMap(([relativePath, content]) =>
			content.split("\n").flatMap((line, index) => {
				const marker = /\/\/ expect: ([\w-]+(?:, [\w-]+)*)$/.exec(line);

				return marker ? marker[1].split(", ").map((rule) => `${relativePath}:${index + 1} ${rule}`) : [];
			}),
		)
		.toSorted();
}

const TEST_HONESTY_CONFIG = {
	categories: { correctness: "off" },
	jsPlugins: [{ name: "test-honesty", specifier: PLUGIN }],
	rules: Object.fromEntries(RULES.map((rule) => [`test-honesty/${rule}`, "error"])),
};

const UPSTREAM_SLEEP_CONFIG = {
	categories: { correctness: "off" },
	jsPlugins: [{ name: "landmines", specifier: LANDMINES }],
	rules: { "landmines/no-fixed-sleep": "error" },
};

function writeFiles(files: Record<string, string>) {
	const root = createTestDir();

	for (const [relativePath, content] of Object.entries(files)) {
		const file = join(root, relativePath);

		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, content);
	}

	return root;
}

function lintDiagnostics(root: string, configFile: string, paths: string[], plugin: string) {
	const run = spawnSync(OXLINT_BIN, ["-c", configFile, "--format", "json", ...paths], { cwd: root, encoding: "utf8" });

	const report: OxlintReport = JSON.parse(run.stdout);

	return report.diagnostics
		.filter((diagnostic) => diagnostic.code.startsWith(`${plugin}(`))
		.map((diagnostic) => {
			const rule = diagnostic.code.slice(plugin.length + 1, -1);

			return `${diagnostic.filename.replaceAll("\\", "/")}:${diagnostic.labels[0].span.line} ${rule}`;
		})
		.toSorted();
}

function lintWith(
	config: typeof TEST_HONESTY_CONFIG | typeof UPSTREAM_SLEEP_CONFIG,
	plugin: string,
	files: Record<string, string>,
) {
	const root = writeFiles({ ".oxlintrc.json": JSON.stringify(config), ...files });

	return lintDiagnostics(root, join(root, ".oxlintrc.json"), Object.keys(files), plugin);
}

function lintFindings(files: Record<string, string>) {
	return lintWith(TEST_HONESTY_CONFIG, "test-honesty", files);
}

function assertFindings(files: Record<string, string>) {
	assert.deepEqual(lintFindings(files), expectedFindings(files));
}

const REPLACEMENTS = `import { mock } from "node:test";
import * as fs from "node:fs";
import path from "node:path";
import { readFileSync } from "node:fs";

class Box {
	render() {
		return 1;
	}
}

export function replace(t: { mock: typeof mock }) {
	mock.method(globalThis, "fetch", async () => new Response()); // expect: no-replaced-dependencies
	t.mock.method(process, "exit", () => undefined); // expect: no-replaced-dependencies
	mock.method(fs, "renameSync", () => undefined); // expect: no-replaced-dependencies
	mock.method(Date, "now", () => 0); // expect: no-replaced-dependencies
	Date.now = () => 0; // expect: no-replaced-dependencies
	mock.method(Box.prototype, "render", () => 2); // expect: no-replaced-dependencies
	mock.module("node:fs", { namedExports: { readFileSync } }); // expect: no-replaced-dependencies
	mock.property(process, "platform", "win32"); // expect: no-replaced-dependencies
	mock.getter(process, "pid", () => 1); // expect: no-replaced-dependencies
	mock.setter(globalThis, "name", () => undefined); // expect: no-replaced-dependencies
	process.kill = () => true; // expect: no-replaced-dependencies
	globalThis.setTimeout = (() => 0) as never; // expect: no-replaced-dependencies
	global.queueMicrotask = () => undefined; // expect: no-replaced-dependencies
	console.log = () => undefined; // expect: no-replaced-dependencies
	(globalThis as { fetch: unknown }).fetch = undefined; // expect: no-replaced-dependencies
	(process.exit as unknown) = undefined; // expect: no-replaced-dependencies
	process.stdout.write = () => true; // expect: no-replaced-dependencies
	Box.prototype.render = () => 3; // expect: no-replaced-dependencies
	(fs as { existsSync: unknown }).existsSync = () => true; // expect: no-replaced-dependencies
	(path as { join: unknown }).join = () => ""; // expect: no-replaced-dependencies
	Object.defineProperty(process, "execPath", { value: "/x" }); // expect: no-replaced-dependencies
	Object.defineProperties(process.stdout, { isTTY: { value: true } }); // expect: no-replaced-dependencies
	Object.assign(globalThis, { fetch: undefined }); // expect: no-replaced-dependencies
	Reflect.set(console, "error", () => undefined); // expect: no-replaced-dependencies
	Reflect.defineProperty(Box.prototype, "render", { value: () => 4 }); // expect: no-replaced-dependencies
	delete (globalThis as { fetch?: unknown }).fetch; // expect: no-replaced-dependencies
}
`;

const ALLOWED_DOUBLES = `import { mock } from "node:test";
import * as fs from "node:fs";

export function observe(session: { getSessionId(): string }, t: { mock: typeof mock }) {
	const exitSpy = mock.method(process, "emitWarning");
	const readSpy = t.mock.method(fs, "readFileSync");
	const spyWithOptions = mock.method(console, "log", { times: 1 });
	const fake = mock.fn(() => 1);
	mock.timers.enable({ apis: ["Date", "setTimeout"] });
	mock.timers.tick(100);
	process.env.FOO = "1";
	Object.assign(process.env, { BAR: "2" });
	delete process.env.FOO;
	process.exitCode = undefined;
	process.argv = ["node", "cli.js"];
	Object.defineProperty(session, "getSessionId", { value: () => "b" });
	session.getSessionId = () => "c";
	const local = { process: 1, prototype: 2 };
	local.process = 2;
	return [exitSpy, readSpy, spyWithOptions, fake, fs.existsSync("x")];
}

export function shadowed(process: { kill: unknown }, console: { log: unknown }) {
	process.kill = undefined;
	console.log = undefined;
}
`;

const SLEEPS = `import { setTimeout as delay, scheduler } from "node:timers/promises";
import * as timers from "node:timers/promises";

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const pause = (ms: number) =>
	new Promise<void>((done) => {
		setTimeout(done, ms);
	});

async function nap(ms: number) {
	await delay(ms);
}

function sleepThenLog(ms: number) {
	console.log(ms);
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function settle(ms: number) {
	if (ms === 0) return Promise.resolve();
	return delay(ms);
}

export function sharedSleep(ms: number) { // expect: no-fixed-sleep-anywhere
	return delay(ms);
}

export const sharedPause = (ms: number) => sleep(ms); // expect: no-fixed-sleep-anywhere

export { nap as sharedNap }; // expect: no-fixed-sleep-anywhere

export async function helper() {
	await delay(10); // expect: no-fixed-sleep-anywhere
	await timers.setTimeout(10); // expect: no-fixed-sleep-anywhere
	await scheduler.wait(10); // expect: no-fixed-sleep-anywhere
	await new Promise((resolve) => setTimeout(resolve, 10)); // expect: no-fixed-sleep-anywhere
	await new Promise((resolve) => globalThis.setTimeout(() => resolve(undefined), 10)); // expect: no-fixed-sleep-anywhere
	await sleep(10); // expect: no-fixed-sleep-anywhere
	await pause(10); // expect: no-fixed-sleep-anywhere
	await nap(10); // expect: no-fixed-sleep-anywhere
	await sharedSleep(10); // expect: no-fixed-sleep-anywhere
	await Bun.sleep(10); // expect: no-fixed-sleep-anywhere
	await new Promise((resolve) => window.setTimeout(resolve, 10)); // expect: no-fixed-sleep-anywhere
	await sleepThenLog(10); // expect: no-fixed-sleep-anywhere
	await settle(10); // expect: no-fixed-sleep-anywhere
	const later = () => delay(1); // expect: no-fixed-sleep-anywhere
	const deferred = function () {
		console.log("deferred");
		return sleep(1); // expect: no-fixed-sleep-anywhere
	};
	await Promise.all([later(), deferred()]);
	for (const ms of [1, 2]) await sleep(ms); // expect: no-fixed-sleep-anywhere
	while (Date.now() < 0) {
		const later = async () => {
			await sleep(1); // expect: no-fixed-sleep-anywhere
		};
		await later();
	}
}

void it("orders events by time", async () => {
	await sleep(5); // expect: no-fixed-sleep-anywhere
});

void it("returns a sleep from an arrow body", () => delay(10)); // expect: no-fixed-sleep-anywhere

void it("returns a multi-statement helper's sleep", () => sleepThenLog(10)); // expect: no-fixed-sleep-anywhere

void it("returns a sleep from a block body", () => {
	console.log("waiting");
	return pause(10); // expect: no-fixed-sleep-anywhere
});
`;

const ALLOWED_WAITS = `import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function poll(check: () => boolean, emitter: NodeJS.EventEmitter) {
	const deadline = Date.now() + 1000;

	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for check");
		await sleep(10);
		await Promise.resolve().then(() => delay(1));
	}
	do {
		await delay(5);
	} while (!check() && Date.now() < deadline);
	for (let attempt = 0; attempt < 3 && !check(); attempt++) await sleep(5);
	await once(emitter, "ready");
	await new Promise((resolve) => emitter.once("done", resolve));
	await setTimeout(() => undefined, 1);
}

export function nextEvent(emitter: NodeJS.EventEmitter) {
	console.log("waiting");
	return once(emitter, "ready");
}

export const timerHandle = () => setTimeout(() => undefined, 1);

void it("returns an event promise", (t) => once(t as unknown as NodeJS.EventEmitter, "done"));
`;

const UPSTREAM_SLEEP_FORMS = `import { afterAll, afterEach, beforeAll, beforeEach, describe, it, test } from "node:test";
import { setTimeout as delay, setTimeout as wait } from "node:timers/promises";
import { "setTimeout" as pause, "scheduler" as clock } from "node:timers/promises";

void describe("every fixed sleep form that landmines/no-fixed-sleep reports", () => {
	beforeAll(async () => {
		await delay(1); // expect: no-fixed-sleep-anywhere
	});
	beforeEach(async () => {
		await wait(1); // expect: no-fixed-sleep-anywhere
	});
	afterEach(async () => {
		await scheduler.wait(1); // expect: no-fixed-sleep-anywhere
	});
	afterAll(async () => {
		await Bun.sleep(1); // expect: no-fixed-sleep-anywhere
	});
	void it("promise forms", async () => {
		await new Promise((resolve) => setTimeout(resolve, 1)); // expect: no-fixed-sleep-anywhere
		await new Promise((resolve) => { // expect: no-fixed-sleep-anywhere
			globalThis.setTimeout(resolve, 1);
		});
		await new Promise(function (resolve) { // expect: no-fixed-sleep-anywhere
			window.setTimeout(() => resolve(undefined), 1);
		});
		await new Promise((done) => setTimeout(() => done(), 1)); // expect: no-fixed-sleep-anywhere
		for (const ms of [1]) await delay(ms); // expect: no-fixed-sleep-anywhere
		if (Date.now() > 0) await delay(1); // expect: no-fixed-sleep-anywhere
	});
	void it("string-literal import names", async () => {
		await pause(1); // expect: no-fixed-sleep-anywhere
		await clock.wait(1); // expect: no-fixed-sleep-anywhere
	});
	void it("callbacks that run while the test waits", async () => {
		await Promise.resolve().then(async () => {
			await delay(1); // expect: no-fixed-sleep-anywhere
		});
	});
	void it.only("member test callee", async () => {
		await delay(1); // expect: no-fixed-sleep-anywhere
	});
	void test.each([1])("each callee", async function () {
		await delay(1); // expect: no-fixed-sleep-anywhere
	});
});
`;

const BOUNDED_POLL = `import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

void describe("bounded poll", () => {
	void it("waits for a file another process writes", async () => {
		const deadline = Date.now() + 1000;
		while (!existsSync("marker")) {
			if (Date.now() >= deadline) throw new Error("timed out waiting for marker");
			// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
			await delay(20);
		}
	});
});
`;

const TIME_LIMITS = `import { after, afterEach, before, beforeEach, describe, it, suite, test } from "node:test";

void describe("suite", { timeout: 1000 }, () => { // expect: no-test-time-limits
	before(() => undefined, { timeout: 5 }); // expect: no-test-time-limits
	after(() => undefined, { timeout: 5 }); // expect: no-test-time-limits
	beforeEach(() => undefined, { timeout: 5 }); // expect: no-test-time-limits
	afterEach(() => undefined, { timeout: 5 }); // expect: no-test-time-limits
	void it("test", { timeout: 1000 }, async (t) => { // expect: no-test-time-limits
		await t.test("subtest", { timeout: 500 }, () => undefined); // expect: no-test-time-limits
		await t.test("subtest without limit", () => undefined);
		t.beforeEach(() => undefined, { timeout: 5 }); // expect: no-test-time-limits
	});
	void it.only("only", { timeout: 5 }, () => undefined); // expect: no-test-time-limits
	void describe.skip("skipped", { timeout: 5 }, () => undefined); // expect: no-test-time-limits
	void test("quoted key", { "timeout": 5 }, () => undefined); // expect: no-test-time-limits
	void suite("suite form", { timeout: 5 }, () => undefined); // expect: no-test-time-limits
	void test("other options", { concurrency: 1, skip: false }, () => undefined);
	void it("code under test takes a timeout", () => {
		const run = (options: { timeout: number }) => options.timeout;
		run({ timeout: 5 });
	});
});
`;

const PROCESS_KILL = "export function patch() {\n\tprocess.kill = () => true; // expect: no-replaced-dependencies\n}\n";

const PROCESS_KILL_IGNORED = "export function patch() {\n\tprocess.kill = () => true;\n}\n";

void describe("test-honesty lint rules (node:test doubles, fixed sleeps, per-test time limits)", () => {
	void it("reports replaced globals, modules, prototypes and process methods in test code", () => {
		assertFindings({ "test/doubles.test.ts": REPLACEMENTS });
	});

	void it("allows observing spies, mock.fn, mock.timers, env changes, local objects and shadowed names", () => {
		assertFindings({ "test/allowed-doubles.test.ts": ALLOWED_DOUBLES });
	});

	void it("reports awaited fixed sleeps in any function of test code, including same-file sleep helpers and exported ones", () => {
		assertFindings({ "test/support/sleeps.ts": SLEEPS });
	});

	void it("allows a sleep inside a while, do or for loop of its function, and waits on events", () => {
		assertFindings({ "test/allowed-waits.test.ts": ALLOWED_WAITS });
	});

	void it("reports every fixed sleep that landmines/no-fixed-sleep reports, so that rule can stay off", () => {
		const files = { "test/upstream-sleeps.test.ts": UPSTREAM_SLEEP_FORMS };

		const expected = expectedFindings(files);

		assert.deepEqual(
			lintWith(UPSTREAM_SLEEP_CONFIG, "landmines", files),
			expected.map((finding) => finding.replace(/ no-fixed-sleep-anywhere$/, " no-fixed-sleep")),
		);
		assert.deepEqual(lintFindings(files), expected);
	});

	void it("lets a deadline-bounded poll in a test body pass the repository's lint configuration", () => {
		const root = writeFiles({ "test/bounded-poll.test.ts": BOUNDED_POLL });

		symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));

		const findings = ["test-honesty", "landmines"].flatMap((plugin) =>
			lintDiagnostics(root, join(REPO_ROOT, ".oxlintrc.json"), ["test/bounded-poll.test.ts"], plugin),
		);

		assert.deepEqual(findings, []);
	});

	void it("reports per-test, per-suite, per-hook and subtest time limits", () => {
		assertFindings({ "test/limits.test.ts": TIME_LIMITS });
	});

	void it("treats test files, test/, src/**/test/, node:test scripts and the live test scripts and their helpers as test code, and nothing else", () => {
		assertFindings({
			"src/area/thing.test.ts": PROCESS_KILL,
			"src/area/test/helper.ts": PROCESS_KILL,
			"test/support/helper.ts": PROCESS_KILL,
			"scripts/live/run.mjs": `import { test } from "node:test";\n${PROCESS_KILL}`,
			"scripts/test-e2e-live-run.mjs": PROCESS_KILL,
			"scripts/test-live-herdr-run.mjs": PROCESS_KILL,
			"scripts/live-test-poll.mjs": PROCESS_KILL,
			"scripts/nested/test-run.mjs": PROCESS_KILL_IGNORED,
			"scripts/latest-tool.mjs": PROCESS_KILL_IGNORED,
			"src/area/plain.ts": PROCESS_KILL_IGNORED,
			"src/attest/plain.ts": PROCESS_KILL_IGNORED,
			"scripts/tool.mjs": PROCESS_KILL_IGNORED,
			"tools/plain.ts": PROCESS_KILL_IGNORED,
		});
	});
});
