import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const OXLINT_BIN = join(REPO_ROOT, "node_modules", ".bin", "oxlint");

const PLUGIN = join(REPO_ROOT, "tools", "oxlint", "test-honesty", "index.ts");

const RULES = ["no-replaced-dependencies", "no-fixed-sleep-anywhere", "no-test-time-limits"];

type OxlintReport = { diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[] };

/**
 * A fixture line that ends in `// expect: <rule>` must get exactly that diagnostic; every other line must get none.
 * The markers are the oracle, so each fixture states its expected findings next to the code.
 */
function expectedFindings(files: Record<string, string>): string[] {
	return Object.entries(files)
		.flatMap(([relativePath, content]) =>
			content.split("\n").flatMap((line, index) => {
				const marker = /\/\/ expect: ([\w-]+(?:, [\w-]+)*)$/.exec(line);

				return marker ? marker[1].split(", ").map((rule) => `${relativePath}:${index + 1} ${rule}`) : [];
			}),
		)
		.toSorted();
}

/** Lint fixture files with only the three test-honesty rules enabled, as a later `.oxlintrc.json` will. */
function lintFindings(files: Record<string, string>): string[] {
	const root = createTestDir();

	const config = {
		categories: { correctness: "off" },
		jsPlugins: [{ name: "test-honesty", specifier: PLUGIN }],
		rules: Object.fromEntries(RULES.map((rule) => [`test-honesty/${rule}`, "error"])),
	};

	for (const [relativePath, content] of Object.entries({ ".oxlintrc.json": JSON.stringify(config), ...files })) {
		const file = join(root, relativePath);

		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, content);
	}

	const run = spawnSync(OXLINT_BIN, ["-c", join(root, ".oxlintrc.json"), "--format", "json", "."], {
		cwd: root,
		encoding: "utf8",
	});

	const report: OxlintReport = JSON.parse(run.stdout);

	return report.diagnostics
		.filter((diagnostic) => diagnostic.code.startsWith("test-honesty("))
		.map((diagnostic) => {
			const rule = diagnostic.code.slice("test-honesty(".length, -1);

			return `${diagnostic.filename.replaceAll("\\", "/")}:${diagnostic.labels[0].span.line} ${rule}`;
		})
		.toSorted();
}

function assertFindings(files: Record<string, string>): void {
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
`;

const ALLOWED_WAITS = `import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepThenLog(ms: number) {
	console.log(ms);
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function poll(check: () => boolean, emitter: NodeJS.EventEmitter) {
	const deadline = Date.now() + 1000;

	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for check");
		await sleep(10);
	}
	do {
		await delay(5);
	} while (!check() && Date.now() < deadline);
	for (let attempt = 0; attempt < 3 && !check(); attempt++) await sleep(5);
	await once(emitter, "ready");
	await new Promise((resolve) => emitter.once("done", resolve));
	await sleepThenLog(1);
	await setTimeout(() => undefined, 1);
}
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

	void it("reports per-test, per-suite, per-hook and subtest time limits", () => {
		assertFindings({ "test/limits.test.ts": TIME_LIMITS });
	});

	void it("treats test files, test/, src/**/test/ and node:test scripts as test code, and nothing else", () => {
		assertFindings({
			"src/area/thing.test.ts": PROCESS_KILL,
			"src/area/test/helper.ts": PROCESS_KILL,
			"test/support/helper.ts": PROCESS_KILL,
			"scripts/live/run.mjs": `import { test } from "node:test";\n${PROCESS_KILL}`,
			"src/area/plain.ts": PROCESS_KILL_IGNORED,
			"src/attest/plain.ts": PROCESS_KILL_IGNORED,
			"scripts/tool.mjs": PROCESS_KILL_IGNORED,
			"tools/plain.ts": PROCESS_KILL_IGNORED,
		});
	});
});
