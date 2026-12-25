// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { type SpawnOptions, spawn } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { footerOf, rootPiCommand } from "../../../scripts/live-test-herdr-app.mjs";
import { isJsonObject, parseJson } from "../session-json.ts";

let releases: Array<() => void> = [];

let liveLockPath = "";

function lockFilePath() {
	return liveLockPath;
}

let testDir = "";

let acquireLiveWindowLock: (scriptName: string) => () => void;

beforeEach(async () => {
	testDir = mkdtempSync(join(tmpdir(), "live-test-guard-"));
	liveLockPath = join(testDir, "window.lock");
	process.env.PI_SUBAGENT_LIVE_LOCK_PATH = liveLockPath;
	({ acquireLiveWindowLock } = await import(`../../../scripts/live-test-guard.mjs?ts=${Date.now()}`));
});

afterEach(() => {
	for (const release of releases.toReversed()) {
		try {
			release();
		} catch {}
	}

	releases = [];
	delete process.env.PI_SUBAGENT_LIVE_LOCK_PATH;
	liveLockPath = "";

	if (testDir) rmSync(testDir, { recursive: true, force: true });
	testDir = "";
});

void describe("live-test-guard", () => {
	void it("refuses a second live window lock while one is active", () => {
		const release = acquireLiveWindowLock("first-test");
		releases.push(release);

		assert.throws(() => acquireLiveWindowLock("second-test"), /Refusing to spawn another live terminal window/);
	});

	void it("allows reacquiring the lock after release", () => {
		const first = acquireLiveWindowLock("first-test");
		first();

		const second = acquireLiveWindowLock("second-test");
		releases.push(second);

		assert.throws(() => acquireLiveWindowLock("third-test"), /Refusing to spawn another live terminal window/);
	});

	const pidAbovePidMax = 2 ** 22;

	void it("takes over a stale lock whose holder pid is dead", () => {
		writeFileSync(lockFilePath(), JSON.stringify({ pid: pidAbovePidMax, script: "ghost-script" }));

		const release = acquireLiveWindowLock("stale-takeover");
		releases.push(release);

		const lock = parseJson(readFileSync(lockFilePath(), "utf8"));

		assert.ok(isJsonObject(lock));
		assert.equal(lock.pid, process.pid);
		assert.equal(lock.script, "stale-takeover");

		assert.throws(() => acquireLiveWindowLock("contender"), /Refusing to spawn another live terminal window/);
	});

	void it("takes over a corrupt lock file", () => {
		writeFileSync(lockFilePath(), "{not json");

		const release = acquireLiveWindowLock("corrupt-takeover");
		releases.push(release);

		const lock = parseJson(readFileSync(lockFilePath(), "utf8"));

		assert.ok(isJsonObject(lock));
		assert.equal(lock.pid, process.pid);
		assert.equal(lock.script, "corrupt-takeover");
	});

	void it("refuses while a live holder runs, names its script and pid, keeps the cause, and preserves the lock", () => {
		const holder = { pid: process.pid, script: "holder-script", startedAt: new Date().toISOString() };

		writeFileSync(lockFilePath(), JSON.stringify(holder));

		assert.throws(
			() => acquireLiveWindowLock("contender"),
			(error: NodeJS.ErrnoException) =>
				error.message ===
					`Refusing to spawn another live terminal window while holder-script is still running (pid ${process.pid}).` &&
				error.cause instanceof Error &&
				"code" in error.cause &&
				error.cause.code === "EEXIST",
		);

		assert.deepEqual(JSON.parse(readFileSync(lockFilePath(), "utf8")), holder);
	});

	void it("names the default lock after the current user, and PI_SUBAGENT_LIVE_LOCK_PATH overrides it", async () => {
		const savedTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = testDir;
		delete process.env.PI_SUBAGENT_LIVE_LOCK_PATH;

		try {
			const guard = await import(`../../../scripts/live-test-guard.mjs?default=${Date.now()}`);
			const user = process.getuid?.() ?? userInfo().username;

			writeFileSync(
				join(testDir, "pi-subagents-live-window.lock"),
				JSON.stringify({ pid: process.pid, script: "other-user" }),
			);

			releases.push(guard.acquireLiveWindowLock("per-user"));

			const lock = parseJson(readFileSync(join(testDir, `pi-subagents-live-window-${user}.lock`), "utf8"));

			assert.ok(isJsonObject(lock));
			assert.equal(lock.script, "per-user");
		} finally {
			if (savedTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = savedTmpdir;
		}
	});

	void it("surfaces non-EEXIST create failures as-is instead of treating them as contention", () => {
		mkdirSync(lockFilePath(), { recursive: true });

		assert.throws(
			() => acquireLiveWindowLock("blocked"),
			(error: NodeJS.ErrnoException) => /EISDIR/.test(error.code ?? error.message),
		);
	});
});

const scriptsDir = resolve(import.meta.dirname, "..", "..", "..", "scripts");

async function runToEnd(
	t: TestContext,
	command: string,
	args: readonly string[],
	options: Pick<SpawnOptions, "cwd" | "env">,
) {
	const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], signal: t.signal });
	let stdout = "";
	let stderr = "";

	child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

	const status = await new Promise<number | null>((done, fail) => {
		child.once("error", fail);
		child.once("close", done);
	});

	return { status, stdout, stderr };
}

interface ScriptRun {
	status: number | null;
	output: string;
	leftovers: string[];
}

async function runLiveScriptWithoutModel(t: TestContext, script: string, extraEnv: Record<string, string> = {}) {
	const scratch = mkdtempSync(join(tmpdir(), "live-script-probe-"));
	const emptyBin = join(scratch, "bin");
	const scratchTmp = join(scratch, "tmp");
	mkdirSync(emptyBin);
	mkdirSync(scratchTmp);

	try {
		const result = await runToEnd(t, process.execPath, [join(scriptsDir, script)], {
			env: {
				PATH: emptyBin,
				HOME: scratch,
				TMPDIR: scratchTmp,
				PI_SUBAGENT_LIVE_LOCK_PATH: join(scratchTmp, "window.lock"),
				...extraEnv,
			},
		});

		return {
			status: result.status,
			output: `${result.stdout}${result.stderr}`,
			leftovers: readdirSync(scratchTmp),
		} satisfies ScriptRun;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

void describe("live script model contract", () => {
	let config: {
		requireLiveTestModel: (env: Record<string, string | undefined>) => string;
		splitLiveTestModel: (ref: string) => { model: string; thinking: string | undefined };
		liveThinkingLine: (ref: string) => string;
		copyLiveConfig: (source: string, target: string, names: string[]) => void;
	};

	let common: {
		buildRootPiEnv: (configDir: string, baseEnv: NodeJS.ProcessEnv, extraEnv?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
	};

	beforeEach(async () => {
		config = await import(`../../../scripts/live-test-config.mjs?ts=${Date.now()}`);
		common = await import(`../../../scripts/live-test-common.mjs?ts=${Date.now()}`);
	});

	void it("fails clearly when no model ref is supplied and never falls back", () => {
		assert.throws(() => config.requireLiveTestModel({}), /PI_SUBAGENT_LIVE_MODEL/);
		assert.throws(() => config.requireLiveTestModel({ PI_SUBAGENT_LIVE_MODEL: "  " }), /PI_SUBAGENT_LIVE_MODEL/);
		assert.equal(config.requireLiveTestModel({ PI_SUBAGENT_LIVE_MODEL: "vendor/model-x:high" }), "vendor/model-x:high");
	});

	void it("splits provider/model:thinking and keeps non-thinking colons in the model id", () => {
		assert.deepEqual(config.splitLiveTestModel("vendor/model-x:high"), { model: "vendor/model-x", thinking: "high" });
		assert.deepEqual(config.splitLiveTestModel("vendor/model-x"), { model: "vendor/model-x", thinking: undefined });
		assert.deepEqual(config.splitLiveTestModel("vendor/model:7b"), { model: "vendor/model:7b", thinking: undefined });
		assert.deepEqual(config.splitLiveTestModel("vendor/model:7b:low"), { model: "vendor/model:7b", thinking: "low" });
		assert.deepEqual(config.splitLiveTestModel("vendor/model-x:max"), { model: "vendor/model-x", thinking: "max" });
	});

	void it("carries the supplied thinking level into child frontmatter and omits it when absent", () => {
		assert.equal(config.liveThinkingLine("vendor/model-x:high"), "thinking: high\n");
		assert.equal(config.liveThinkingLine("vendor/model-x"), "");
	});

	void it("copies config owner-only and removes the dir when a copy fails", () => {
		const root = mkdtempSync(join(tmpdir(), "live-config-copy-"));

		try {
			const source = join(root, "source");
			mkdirSync(source);
			writeFileSync(join(source, "auth.json"), "{}");
			chmodSync(join(source, "auth.json"), 0o644);

			const target = join(root, "agent");
			config.copyLiveConfig(source, target, ["auth.json", "absent.json"]);

			assert.equal(statSync(join(target, "auth.json")).mode & 0o777, 0o600);
			assert.equal(statSync(target).mode & 0o777, 0o700);
			assert.equal(readFileSync(join(target, "auth.json"), "utf8"), "{}");

			const brokenSource = join(root, "broken");
			mkdirSync(join(brokenSource, "auth.json"), { recursive: true });
			const brokenTarget = join(root, "broken-agent");

			assert.throws(() => config.copyLiveConfig(brokenSource, brokenTarget, ["auth.json"]));
			assert.throws(() => statSync(brokenTarget), /ENOENT/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	void it("copies settings.json normalized: no inherited packages or theme and quiet startup off", () => {
		const root = mkdtempSync(join(tmpdir(), "live-config-settings-"));

		try {
			const source = join(root, "source");
			mkdirSync(source);
			writeFileSync(
				join(source, "settings.json"),
				JSON.stringify({
					packages: ["npm:some-user-pkg"],
					quietStartup: true,
					theme: "dark",
					defaultProvider: "vendor",
				}),
			);

			const target = join(root, "agent");
			config.copyLiveConfig(source, target, ["settings.json"]);

			const written = parseJson(readFileSync(join(target, "settings.json"), "utf8"));
			assert.ok(isJsonObject(written));

			assert.equal(written.quietStartup, false);
			assert.equal("packages" in written, false);
			assert.equal("theme" in written, false);
			assert.equal(written.defaultProvider, "vendor");
			assert.equal(statSync(join(target, "settings.json")).mode & 0o777, 0o600);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	void it("copies an unparseable settings.json raw instead of failing setup", () => {
		const root = mkdtempSync(join(tmpdir(), "live-config-settings-"));

		try {
			const source = join(root, "source");
			mkdirSync(source);
			writeFileSync(join(source, "settings.json"), "{not json");

			const target = join(root, "agent");
			config.copyLiveConfig(source, target, ["settings.json"]);

			assert.equal(readFileSync(join(target, "settings.json"), "utf8"), "{not json");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	void it("fails on a missing model before creating any temp dir, lock, or process", async (t) => {
		const scripts = [
			"test-e2e-live-builtin-tools.mjs",
			"test-e2e-live-background-parent.mjs",
			"test-e2e-live-busy-parent.mjs",
			"test-e2e-live-child-role.mjs",
		];

		for (const script of scripts) {
			// oxlint-disable-next-line no-await-in-loop -- one script process at a time
			const run = await runLiveScriptWithoutModel(t, script);

			assert.notEqual(run.status, 0, `${script} must fail without a model ref`);
			assert.match(run.output, /PI_SUBAGENT_LIVE_MODEL/, script);
			assert.deepEqual(run.leftovers, [], `${script} created resources before failing`);
		}
	});

	void it("skips cleanly without creating surfaces when opt-in or model is missing", async (t) => {
		for (const script of ["test-live-herdr-pi.mjs", "test-live-herdr-timeout-wrap-up.mjs"]) {
			// oxlint-disable-next-line no-await-in-loop -- one script process at a time
			const run = await runLiveScriptWithoutModel(t, script);

			assert.equal(run.status, 0, script);
			assert.match(run.output, /^SKIP /, script);
			assert.deepEqual(run.leftovers, [], script);
		}

		const noModel = await runLiveScriptWithoutModel(t, "test-live-herdr-pi.mjs", {
			PI_SUBAGENT_ALLOW_LIVE_WINDOWS: "1",
		});

		assert.equal(noModel.status, 0);
		assert.match(noModel.output, /^SKIP .*PI_SUBAGENT_LIVE_MODEL/);
		assert.deepEqual(noModel.leftovers, []);
	});

	void it("strips inherited spawn-grant and lineage env from a root pi run, keeping explicit overrides", () => {
		const rootLineageKeys = [
			"PI_SUBAGENT_SPAWNABLE",
			"PI_SUBAGENT_SPAWN_BUDGET",
			"PI_SUBAGENT_SPAWN_DEPTH",
			"PI_SUBAGENT_SPAWN_WIDTH",
			"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
			"PI_SUBAGENT_PARENT_SESSION",
			"PI_SUBAGENT_SESSION",
			"PI_SUBAGENT_RUN_USAGE_FILE",
			"PI_SUBAGENT_JOB_LOG_DIR",
			"PI_SUBAGENT_JOB_LOG_ERROR",
			"PI_SUBAGENT_FOLDER_WORKTREE",
			"PI_SUBAGENT_FOLDER_WORKTREE_RECORDS",
		];

		const dirtyBase: NodeJS.ProcessEnv = {
			PATH: "/bin",
			PI_SUBAGENT_SPAWNABLE: "some-agent",
			PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "2",
			PI_SUBAGENT_PARENT_SESSION: "/outer/session.jsonl",
			PI_SUBAGENT_SESSION: "/outer/child.jsonl",
			PI_SUBAGENT_RUN_USAGE_FILE: "/outer/child.jsonl.run-usage-1",
			PI_SUBAGENT_JOB_LOG_DIR: "/tmp/pi-jobs-1000/outer",
			PI_SUBAGENT_JOB_LOG_ERROR: "outer failure",
			PI_SUBAGENT_FOLDER_WORKTREE: "/outer/worktree",
			PI_SUBAGENT_FOLDER_WORKTREE_RECORDS: "/outer/records",
			PI_SUBAGENT_AGENT: "outer",
			PI_DENY_TOOLS: "bash",
			PI_SUBAGENT_EXEC_COMMAND: "1",
			PI_SUBAGENT_NO_SESSION: "1",
		};

		const env = common.buildRootPiEnv("/tmp/live-agent", dirtyBase);

		for (const key of rootLineageKeys) {
			assert.equal(key in env, false, key);
		}

		assert.equal(env.PI_CODING_AGENT_DIR, "/tmp/live-agent");
		assert.equal(env.PI_SUBAGENT_AGENT, "");
		assert.equal(env.PI_DENY_TOOLS, "");
		assert.equal(env.PI_SUBAGENT_EXEC_COMMAND, "", "an outer child's exec_command opt-in never reaches the root");
		assert.equal(
			env.PI_SUBAGENT_NO_SESSION,
			"",
			"an outer no-session child's ownership of its session file never reaches the root",
		);

		const optedIn = common.buildRootPiEnv("/tmp/live-agent", dirtyBase, { PI_SUBAGENT_SPAWNABLE: "other-agent" });

		assert.equal(optedIn.PI_SUBAGENT_SPAWNABLE, "other-agent");
	});

	void it("delivers a root-sanitized env to the pi process that the Herdr app harness types into a shell", async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "herdr-app-shell-probe-"));

		try {
			const fakePi = join(scratch, "pi");
			const capture = join(scratch, "pi-env.txt");
			const argsCapture = join(scratch, "pi-args.txt");
			writeFileSync(
				fakePi,
				`#!/bin/sh\n/usr/bin/env | /usr/bin/grep '^PI_' | /usr/bin/sort > "$PI_TEST_ENV_CAPTURE"\nfor a in "$@"; do printf '%s\\n' "$a"; done > "$PI_TEST_ARGS_CAPTURE"\n`,
				{ mode: 0o755 },
			);

			const ctx = {
				tmpRoot: scratch,
				configDir: join(scratch, "agent"),
				sessionDir: join(scratch, "sessions"),
				model: "fake/model-x",
			};

			const command = rootPiCommand(ctx, {
				piBin: fakePi,
				env: { PI_SUBAGENT_HERDR_PLACEMENT: "tab", PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS: "0" },
				print: "it's a prompt with 'quotes' and $HOME",
			});

			const result = await runToEnd(t, "/bin/sh", ["-c", command], {
				env: {
					PATH: "/usr/bin:/bin",
					HOME: scratch,
					PI_TEST_ENV_CAPTURE: capture,
					PI_TEST_ARGS_CAPTURE: argsCapture,
					PI_DENY_TOOLS: "subagent,subagent_resume",
					PI_SUBAGENT_EXEC_COMMAND: "1",
					PI_SUBAGENT_AGENT: "outer-child",
					PI_SUBAGENT_NAME: "outer",
					PI_SUBAGENT_AUTO_EXIT: "1",
					PI_SUBAGENT_EXTENSIONS: "npm:outer-ext",
					PI_SUBAGENT_CACHE_DIR: "/outer/artifacts",
					PI_PACKAGE_DIR: "/outer/pkg",
					PI_SUBAGENT_SPAWNABLE: "outer-agent",
					PI_SUBAGENT_SPAWN_BUDGET: "7",
					PI_SUBAGENT_SPAWN_DEPTH: "2",
					PI_SUBAGENT_SPAWN_WIDTH: "3",
					PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "2",
					PI_SUBAGENT_PARENT_SESSION: "/outer/parent.jsonl",
					PI_SUBAGENT_SESSION: "/outer/child.jsonl",
					PI_SUBAGENT_RUN_USAGE_FILE: "/outer/child.jsonl.run-usage-1",
					PI_SUBAGENT_JOB_LOG_DIR: "/tmp/pi-jobs-1000/outer",
					PI_SUBAGENT_JOB_LOG_ERROR: "outer failure",
					PI_SUBAGENT_FOLDER_WORKTREE: "/outer/worktree",
					PI_SUBAGENT_FOLDER_WORKTREE_RECORDS: "/outer/records",
					PI_SUBAGENT_NO_SESSION: "1",
				},
			});

			assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

			const delivered = Object.fromEntries(
				readFileSync(capture, "utf8")
					.split("\n")
					.filter((line) => line.includes("="))
					.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
			);

			for (const key of [
				"PI_PACKAGE_DIR",
				"PI_SUBAGENT_AGENT",
				"PI_SUBAGENT_NAME",
				"PI_SUBAGENT_AUTO_EXIT",
				"PI_SUBAGENT_EXTENSIONS",
				"PI_DENY_TOOLS",
				"PI_SUBAGENT_EXEC_COMMAND",
				"PI_SUBAGENT_NO_SESSION",
			]) {
				assert.equal(delivered[key], "", `${key} must be blank for a root parent`);
			}

			for (const key of [
				"PI_SUBAGENT_SPAWNABLE",
				"PI_SUBAGENT_SPAWN_BUDGET",
				"PI_SUBAGENT_SPAWN_DEPTH",
				"PI_SUBAGENT_SPAWN_WIDTH",
				"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
				"PI_SUBAGENT_PARENT_SESSION",
				"PI_SUBAGENT_SESSION",
				"PI_SUBAGENT_RUN_USAGE_FILE",
				"PI_SUBAGENT_JOB_LOG_DIR",
				"PI_SUBAGENT_JOB_LOG_ERROR",
				"PI_SUBAGENT_FOLDER_WORKTREE",
				"PI_SUBAGENT_FOLDER_WORKTREE_RECORDS",
			]) {
				assert.equal(key in delivered, false, `${key} must be absent for a root parent`);
			}

			assert.equal(delivered.PI_CODING_AGENT_DIR, ctx.configDir);
			assert.equal(delivered.PI_SUBAGENT_CACHE_DIR, join(scratch, "cache"));
			assert.equal(delivered.PI_SUBAGENT_HERDR_PLACEMENT, "tab");
			assert.equal(delivered.PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS, "0");

			const args = readFileSync(argsCapture, "utf8").split("\n").slice(0, -1);
			assert.deepEqual(args.slice(0, 2), ["--model", "fake/model-x"]);
			assert.deepEqual(args.slice(-2), ["-p", "it's a prompt with 'quotes' and $HOME"]);
			assert.equal(args[args.indexOf("--session-dir") + 1], ctx.sessionDir);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

void describe("live Herdr app harness screen reading", () => {
	const screen = [
		" Thinking...",
		" I can't quit the session from here. ─── not a rule",
		"",
		"─".repeat(60),
		"",
		"─".repeat(60),
		"/tmp/pi-fm-lhp-smoke-6LKZZ0",
		"↑2 ↓200 R1.7k W5.7k 0.8%/1.0M (auto)            (anthropic) claude-haiku-5-5 • medium",
	].join("\n");

	void it("returns the lines below the last rule of a Pi screen, and nothing for a screen without one", () => {
		assert.equal(
			footerOf(screen),
			"/tmp/pi-fm-lhp-smoke-6LKZZ0\n↑2 ↓200 R1.7k W5.7k 0.8%/1.0M (auto)            (anthropic) claude-haiku-5-5 • medium",
		);
		assert.equal(footerOf("$ ls\nfile.txt\n$ "), "");
	});
});

void describe("live script polling", () => {
	let pollUntil: (
		step: () => number | undefined | Promise<number | undefined>,
		options: { timeoutMs: number; intervalMs: number },
	) => Promise<number | undefined>;

	beforeEach(async () => {
		({ pollUntil } = await import(`../../../scripts/live-test-poll.mjs?ts=${Date.now()}`));
	});

	void it("returns the first defined step result, including falsy values, waiting the interval between attempts", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
		let attempts = 0;

		const polling = pollUntil(
			() => {
				attempts += 1;

				return attempts < 3 ? undefined : 0;
			},
			{ timeoutMs: 5_000, intervalMs: 40 },
		);

		for (const made of [1, 2]) {
			// oxlint-disable-next-line no-await-in-loop -- the poll must reach its wait before the clock moves
			await new Promise((done) => setImmediate(done));
			t.mock.timers.tick(39);
			// oxlint-disable-next-line no-await-in-loop -- lets an attempt that came too early run before it is counted
			await new Promise((done) => setImmediate(done));
			assert.equal(attempts, made, "no attempt before the interval is over");
			t.mock.timers.tick(1);
		}

		assert.equal(await polling, 0);
		assert.equal(attempts, 3);
	});

	void it("checks the deadline before each attempt, so a zero timeout never runs the step", async () => {
		let calls = 0;

		const result = await pollUntil(
			() => {
				calls += 1;

				return 1;
			},
			{ timeoutMs: 0, intervalMs: 1 },
		);

		assert.equal(result, undefined);
		assert.equal(calls, 0);
	});

	void it("stops at the timeout when the predicate never becomes ready", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
		let calls = 0;

		const polling = pollUntil(
			() => {
				calls += 1;

				return undefined;
			},
			{ timeoutMs: 120, intervalMs: 30 },
		);

		for (let waited = 0; waited < 120; waited += 30) {
			// oxlint-disable-next-line no-await-in-loop -- the poll must reach its next wait before the clock moves
			await new Promise((done) => setImmediate(done));
			t.mock.timers.tick(30);
		}

		assert.equal(await polling, undefined);
		assert.equal(calls, 4, "one attempt at 0, 30, 60 and 90 ms, none at the deadline");
	});

	void it("runs async steps one at a time", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		let running = 0;
		let overlapped = false;
		let calls = 0;
		const steps: Array<() => void> = [];

		const polling = pollUntil(
			async () => {
				running += 1;
				overlapped ||= running > 1;
				await new Promise<void>((done) => steps.push(done));
				running -= 1;
				calls += 1;

				return calls < 3 ? undefined : calls;
			},
			{ timeoutMs: 5_000, intervalMs: 1 },
		);

		for (let step = 0; step < 3; step += 1) {
			// oxlint-disable-next-line no-await-in-loop -- each round lets the poll reach its next step before the clock moves
			await new Promise((done) => setImmediate(done));
			t.mock.timers.tick(10);
			assert.equal(steps.length, step + 1, "no step starts while the previous one runs");
			steps[step]?.();
			// oxlint-disable-next-line no-await-in-loop -- the finished step must settle before the poll's interval
			await new Promise((done) => setImmediate(done));
			t.mock.timers.tick(1);
		}

		assert.equal(await polling, 3);
		assert.equal(overlapped, false);
		assert.equal(calls, 3);
	});

	void it("propagates a step failure immediately instead of retrying", async () => {
		let calls = 0;

		await assert.rejects(
			pollUntil(
				() => {
					calls += 1;

					throw new Error("step failed");
				},
				{ timeoutMs: 5_000, intervalMs: 1 },
			),
			/step failed/,
		);

		assert.equal(calls, 1);
	});
});

void describe("live script observation windows", () => {
	let holdsFor: (
		check: () => boolean | Promise<boolean>,
		options: { windowMs: number; intervalMs: number },
	) => Promise<boolean>;

	beforeEach(async () => {
		({ holdsFor } = await import(`../../../scripts/live-test-poll.mjs?ts=${Date.now()}`));
	});

	void it("ends a window at the first look that sees the condition broken", async () => {
		let looks = 0;

		const held = await holdsFor(
			() => {
				looks += 1;

				return looks < 3;
			},
			{ windowMs: 60_000, intervalMs: 1 },
		);

		assert.equal(held, false);
		assert.equal(looks, 3);
	});

	void it("reports a condition that held at every look until the window closed", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
		let looks = 0;

		const window = holdsFor(
			() => {
				looks += 1;

				return true;
			},
			{ windowMs: 30, intervalMs: 10 },
		);

		for (let tick = 0; tick < 4; tick += 1) {
			// oxlint-disable-next-line no-await-in-loop -- each round lets the window reach its next look before the clock moves
			await new Promise((done) => setImmediate(done));
			t.mock.timers.tick(10);
		}

		assert.equal(await window, true);
		assert.equal(looks, 4);
	});
});

void describe("live verified fan-out verifier contract", () => {
	void it("carries models-store.json into the isolated private config so store-only endpoints resolve", async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "vf-config-probe-"));

		try {
			const bin = join(scratch, "bin");
			const scratchTmp = join(scratch, "tmp");
			const sourceConfig = join(scratch, "source-config");
			mkdirSync(bin);
			mkdirSync(scratchTmp);
			mkdirSync(sourceConfig);
			symlinkSync("/usr/bin/git", join(bin, "git"));
			writeFileSync(
				join(sourceConfig, "auth.json"),
				JSON.stringify({ fakeprov: { type: "api_key", key: "FAKE-NOT-A-SECRET" } }),
			);
			writeFileSync(join(sourceConfig, "models.json"), "{}");
			writeFileSync(join(sourceConfig, "settings.json"), "{}");
			writeFileSync(
				join(sourceConfig, "models-store.json"),
				JSON.stringify({
					fakeprov: {
						models: [{ id: "present-verifier", baseUrl: "http://127.0.0.1:9/v1" }],
					},
				}),
			);

			const result = await runToEnd(t, process.execPath, [join(scriptsDir, "test-e2e-live-verified-fanout.mjs")], {
				env: {
					PATH: bin,
					HOME: scratch,
					TMPDIR: scratchTmp,
					PI_SUBAGENT_ALLOW_VERIFIED_E2E: "1",
					PI_SUBAGENT_VF_E2E_MODEL: "fakeprov/candidate-1",
					PI_SUBAGENT_VF_E2E_VERIFIER_MODEL: "fakeprov/absent-verifier",
					PI_SUBAGENT_KEEP_E2E_TMP: "1",
					PI_CODING_AGENT_DIR: sourceConfig,
				},
			});

			const output = `${result.stdout}${result.stderr}`;

			assert.notEqual(result.status, 0, output);
			assert.match(output, /no usable endpoint/);
			assert.match(output, /No attempt was launched/);

			const keptRoot = readdirSync(scratchTmp).find((entry) => entry.startsWith("pi-vf-e2e-"));

			assert.ok(keptRoot, "kept tmp root not found");

			const configDir = join(scratchTmp, keptRoot, "agent");

			assert.equal(statSync(configDir).mode & 0o777, 0o700);

			for (const name of ["auth.json", "models.json", "settings.json", "models-store.json"]) {
				assert.equal(statSync(join(configDir, name)).mode & 0o777, 0o600, name);
			}

			assert.match(readFileSync(join(configDir, "models-store.json"), "utf8"), /fakeprov/);

			const resolverUrl = new URL("../../vf/verifier-profile.ts", import.meta.url).href;

			const resolveProbe = await runToEnd(
				t,
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`import { resolveVerifierModel } from ${JSON.stringify(resolverUrl)};
const resolved = resolveVerifierModel({ override: "fakeprov/present-verifier", baseCwd: process.cwd(), env: {} });
process.stdout.write(JSON.stringify(resolved.env));`,
				],
				{
					cwd: scratch,
					env: { PATH: bin, HOME: scratch, TMPDIR: scratchTmp, PI_CODING_AGENT_DIR: configDir },
				},
			);

			assert.equal(resolveProbe.status, 0, resolveProbe.stderr);
			assert.deepEqual(parseJson(resolveProbe.stdout), {
				OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
				OPENAI_API_KEY: "FAKE-NOT-A-SECRET",
			});
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	void it("needs an explicit verifier model only once the live opt-in is present, and fails before creating resources", async (t) => {
		const script = "test-e2e-live-verified-fanout.mjs";

		const noOptIn = await runLiveScriptWithoutModel(t, script);

		assert.notEqual(noOptIn.status, 0);
		assert.match(noOptIn.output, /PI_SUBAGENT_ALLOW_VERIFIED_E2E=1/);
		assert.deepEqual(noOptIn.leftovers, []);

		const optedIn = await runLiveScriptWithoutModel(t, script, {
			PI_SUBAGENT_ALLOW_VERIFIED_E2E: "1",
			PI_SUBAGENT_VF_E2E_MODEL: "vendor/candidate-x:high",
		});

		assert.notEqual(optedIn.status, 0);
		assert.match(optedIn.output, /PI_SUBAGENT_VF_E2E_VERIFIER_MODEL/);
		assert.deepEqual(optedIn.leftovers, []);

		const noCandidate = await runLiveScriptWithoutModel(t, script, {
			PI_SUBAGENT_ALLOW_VERIFIED_E2E: "1",
			PI_SUBAGENT_VF_E2E_VERIFIER_MODEL: "vendor/verifier-x",
		});

		assert.notEqual(noCandidate.status, 0);
		assert.match(noCandidate.output, /PI_SUBAGENT_LIVE_MODEL/);
		assert.deepEqual(noCandidate.leftovers, []);
	});
});
