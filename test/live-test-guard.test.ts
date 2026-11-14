import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { afterEach, beforeEach, describe, it } from "node:test";
import { footerOf, rootPiCommand } from "../scripts/live-test-herdr-app.mjs";
import { isJsonObject, parseJson } from "../src/session/session-json.ts";

let releases: Array<() => void> = [];

let liveLockPath = "";

function lockFilePath(): string {
	return liveLockPath;
}

let testDir = "";

let acquireLiveWindowLock: (scriptName: string) => () => void;

let requireLiveWindowOptIn: (scriptName: string) => void;

beforeEach(async () => {
	testDir = mkdtempSync(join(tmpdir(), "live-test-guard-"));
	liveLockPath = join(testDir, "window.lock");
	process.env.PI_SUBAGENT_LIVE_LOCK_PATH = liveLockPath;
	({ acquireLiveWindowLock, requireLiveWindowOptIn } = await import(`../scripts/live-test-guard.mjs?ts=${Date.now()}`));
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
	void it("refuses live window scripts unless explicitly opted in", () => {
		delete process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS;
		assert.throws(() => requireLiveWindowOptIn("test-e2e-live"), /PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1/);

		process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS = "1";
		assert.doesNotThrow(() => requireLiveWindowOptIn("test-e2e-live"));
		delete process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS;
	});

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

		// The reacquired lock is a real lock: a third caller is refused until it is released.
		assert.throws(() => acquireLiveWindowLock("third-test"), /Refusing to spawn another live terminal window/);
	});

	// A pid far above the kernel's default pid_max is never alive, so this
	// stubs a stale holder without spawning anything.
	const deadPid = 2 ** 22;

	void it("takes over a stale lock whose holder pid is dead", () => {
		writeFileSync(lockFilePath(), JSON.stringify({ pid: deadPid, script: "ghost-script" }));

		const release = acquireLiveWindowLock("stale-takeover");
		releases.push(release);

		const lock = parseJson(readFileSync(lockFilePath(), "utf8"));

		assert.ok(isJsonObject(lock));
		assert.equal(lock.pid, process.pid);
		assert.equal(lock.script, "stale-takeover");

		// The takeover wrote a real lock: a second contender is refused.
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
		// This test process is the live holder, so liveness is real, not stubbed.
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

	// Requirement: the default lock is per user, so another user's lock in the shared temp dir never blocks this one.
	void it("names the default lock after the current user, and PI_SUBAGENT_LIVE_LOCK_PATH overrides it", async () => {
		const savedTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = testDir;
		delete process.env.PI_SUBAGENT_LIVE_LOCK_PATH;

		try {
			const guard = await import(`../scripts/live-test-guard.mjs?default=${Date.now()}`);
			const user = process.getuid?.() ?? userInfo().username;

			// Another user's lock under the old shared name must not matter.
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
		// A directory at the lock path: openSync "wx" hits EEXIST (O_EXCL), the
		// reader and cleanup then fail with EISDIR, which must surface instead of
		// being reported as a held lock.
		mkdirSync(lockFilePath(), { recursive: true });

		assert.throws(
			() => acquireLiveWindowLock("blocked"),
			(error: NodeJS.ErrnoException) => /EISDIR/.test(error.code ?? error.message),
		);
	});
});

const scriptsDir = resolve(import.meta.dirname, "..", "scripts");

const SPAWN_TIMEOUT_MS = 30_000;

/** Same pattern the subagent tool enforces for launch names (src/tools/subagent-tools.ts). */
const MACHINE_HANDLE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,3}$/;

const MACHINE_HANDLE_MAX_LENGTH = 32;

interface ScriptRun {
	status: number | null;
	output: string;
	leftovers: string[];
}

/**
 * Run a live script with no model ref and nothing that can reach a provider:
 * an empty PATH hides `pi`, `herdr-core`, and `herdr-app`, and HOME/TMPDIR point at a
 * scratch dir. `leftovers` lists what the script created in that TMPDIR.
 */
function runLiveScriptWithoutModel(script: string, extraEnv: Record<string, string> = {}): ScriptRun {
	const scratch = mkdtempSync(join(tmpdir(), "live-script-probe-"));
	const emptyBin = join(scratch, "bin");
	const scratchTmp = join(scratch, "tmp");
	mkdirSync(emptyBin);
	mkdirSync(scratchTmp);

	try {
		const result = spawnSync(process.execPath, [join(scriptsDir, script)], {
			encoding: "utf8",
			timeout: SPAWN_TIMEOUT_MS,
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
		};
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
		rootIsolationUnsetFlags: () => string;
		rootIsolationBlankAssignments: () => string;
		buildRootPiEnv: (configDir: string, baseEnv: NodeJS.ProcessEnv, extraEnv?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
	};

	beforeEach(async () => {
		config = await import(`../scripts/live-test-config.mjs?ts=${Date.now()}`);
		common = await import(`../scripts/live-test-common.mjs?ts=${Date.now()}`);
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

			// A directory where a file is expected makes copyFileSync fail mid-copy.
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

			// quietStartup: true suppresses pi's startup header, which is what
			// herdr/TUI readiness gates match on; copied packages add
			// network-dependent install time to every fresh-config start; a copied
			// theme names a themes folder the config root does not carry.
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

	void it("fails on a missing model before creating any temp dir, lock, or process", () => {
		const scripts = [
			"test-e2e-live-deny-tools.mjs",
			"test-e2e-live-extensions.mjs",
			"test-e2e-live-mixed-batch.mjs",
			"test-e2e-live-stop-after-turn.mjs",
			"test-e2e-live-terminal-stop.mjs",
			"test-e2e-live-tools.mjs",
			"test-e2e-live-skill-visibility.mjs",
			"test-e2e-live-skill-visibility-codex.mjs",
			"test-e2e-live-fork-compact.mjs",
			"test-frontmatter-env.mjs",
		];

		for (const script of scripts) {
			const run = runLiveScriptWithoutModel(script);

			assert.notEqual(run.status, 0, `${script} must fail without a model ref`);
			assert.match(run.output, /PI_SUBAGENT_LIVE_MODEL/, script);
			assert.deepEqual(run.leftovers, [], `${script} created resources before failing`);
		}
	});

	void it("keeps the window opt-in refusal first, then the model check, before any lock or temp dir", () => {
		for (const script of [
			"test-e2e-live-blocking.mjs",
			"test-e2e-live-mix-blocking.mjs",
			"test-frontmatter-mode-interactive.mjs",
		]) {
			const noOptIn = runLiveScriptWithoutModel(script);

			assert.notEqual(noOptIn.status, 0, script);
			assert.match(noOptIn.output, /PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1/, script);
			assert.deepEqual(noOptIn.leftovers, [], script);

			const noModel = runLiveScriptWithoutModel(script, { PI_SUBAGENT_ALLOW_LIVE_WINDOWS: "1" });

			assert.notEqual(noModel.status, 0, script);
			assert.match(noModel.output, /PI_SUBAGENT_LIVE_MODEL/, script);
			assert.deepEqual(noModel.leftovers, [], `${script} created a lock or temp dir before the model check`);
		}
	});

	void it("skips cleanly without creating surfaces when opt-in or model is missing", () => {
		for (const script of ["test-live-herdr-pi.mjs", "test-live-herdr-timeout-wrap-up.mjs"]) {
			const run = runLiveScriptWithoutModel(script);

			assert.equal(run.status, 0, script);
			assert.match(run.output, /^SKIP /, script);
			assert.deepEqual(run.leftovers, [], script);
		}

		const noModel = runLiveScriptWithoutModel("test-live-herdr-pi.mjs", { PI_SUBAGENT_ALLOW_LIVE_WINDOWS: "1" });

		assert.equal(noModel.status, 0);
		assert.match(noModel.output, /^SKIP .*PI_SUBAGENT_LIVE_MODEL/);
		assert.deepEqual(noModel.leftovers, []);
	});

	void it("strips inherited spawn-grant and lineage env from a root pi run, keeping explicit overrides", () => {
		// The spawn-grant keys come from the runtime's grant env (src/spawn), the
		// lineage keys from launch injection (src/launch/prep.ts). Pinned here by
		// value so a new grant or lineage variable must extend the live-test
		// boundary deliberately. Absent beats blank: an empty
		// PI_SUBAGENT_SPAWNABLE is a deny-all grant.
		const rootLineageKeys = [
			"PI_SUBAGENT_SPAWNABLE",
			"PI_SUBAGENT_SPAWN_BUDGET",
			"PI_SUBAGENT_SPAWN_DEPTH",
			"PI_SUBAGENT_SPAWN_WIDTH",
			"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
			"PI_SUBAGENT_PARENT_SESSION",
			"PI_SUBAGENT_SESSION",
		];

		const dirtyBase: NodeJS.ProcessEnv = {
			PATH: "/bin",
			PI_SUBAGENT_SPAWNABLE: "some-agent",
			PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "2",
			PI_SUBAGENT_PARENT_SESSION: "/outer/session.jsonl",
			PI_SUBAGENT_SESSION: "/outer/child.jsonl",
			PI_SUBAGENT_AGENT: "outer",
			PI_DENY_TOOLS: "bash",
		};

		const env = common.buildRootPiEnv("/tmp/live-agent", dirtyBase);

		for (const key of rootLineageKeys) {
			assert.equal(key in env, false, key);
		}

		assert.equal(env.PI_CODING_AGENT_DIR, "/tmp/live-agent");
		assert.equal(env.PI_SUBAGENT_AGENT, "");
		assert.equal(env.PI_DENY_TOOLS, "");

		// A test that deliberately exercises a grant keeps its negative behavior.
		const optedIn = common.buildRootPiEnv("/tmp/live-agent", dirtyBase, { PI_SUBAGENT_SPAWNABLE: "other-agent" });

		assert.equal(optedIn.PI_SUBAGENT_SPAWNABLE, "other-agent");
	});

	void it("renders env -u flags for every root lineage key and blanks every identity/denial key", () => {
		const flags = common.rootIsolationUnsetFlags();

		for (const key of [
			"PI_SUBAGENT_SPAWNABLE",
			"PI_SUBAGENT_SPAWN_BUDGET",
			"PI_SUBAGENT_SPAWN_DEPTH",
			"PI_SUBAGENT_SPAWN_WIDTH",
			"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
			"PI_SUBAGENT_PARENT_SESSION",
			"PI_SUBAGENT_SESSION",
		]) {
			assert.match(flags, new RegExp(`-u ${key}\\b`), key);
		}

		const blanks = common.rootIsolationBlankAssignments();

		for (const key of [
			"PI_PACKAGE_DIR",
			"PI_SUBAGENT_AGENT",
			"PI_SUBAGENT_NAME",
			"PI_SUBAGENT_AUTO_EXIT",
			"PI_SUBAGENT_EXTENSIONS",
			"PI_DENY_TOOLS",
			"PI_ARTIFACT_PROJECT_ROOT",
		]) {
			assert.match(blanks, new RegExp(`(?:^| )${key}=`), key);
		}
	});

	void it("delivers a root-sanitized env to the pi process that the Herdr app harness types into a shell", () => {
		// Runs the command rootPiCommand builds (live-test-herdr-app.mjs types it into a Herdr app terminal) through
		// /bin/sh under a poisoned caller env, as the terminal's shell would, with a fake pi that records the PI_*
		// environment and the arguments it receives (marker keys only, no secrets, no network).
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

			const result = spawnSync("/bin/sh", ["-c", command], {
				encoding: "utf8",
				timeout: SPAWN_TIMEOUT_MS,
				env: {
					PATH: "/usr/bin:/bin",
					HOME: scratch,
					PI_TEST_ENV_CAPTURE: capture,
					PI_TEST_ARGS_CAPTURE: argsCapture,
					// Poisoned caller env: a non-spawning subagent exports tool denials that include subagent plus its
					// caller identity; the root parent must not inherit either.
					PI_DENY_TOOLS: "subagent,subagent_resume",
					PI_SUBAGENT_AGENT: "outer-child",
					PI_SUBAGENT_NAME: "outer",
					PI_SUBAGENT_AUTO_EXIT: "1",
					PI_SUBAGENT_EXTENSIONS: "npm:outer-ext",
					PI_ARTIFACT_PROJECT_ROOT: "/outer/artifacts",
					PI_PACKAGE_DIR: "/outer/pkg",
					PI_SUBAGENT_SPAWNABLE: "outer-agent",
					PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "2",
					PI_SUBAGENT_PARENT_SESSION: "/outer/parent.jsonl",
					PI_SUBAGENT_SESSION: "/outer/child.jsonl",
				},
			});

			assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

			const delivered = Object.fromEntries(
				readFileSync(capture, "utf8")
					.split("\n")
					.filter((line) => line.includes("="))
					.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
			);

			// Identity/denial blanks mirror buildRootPiEnv for a root parent.
			for (const key of [
				"PI_PACKAGE_DIR",
				"PI_SUBAGENT_AGENT",
				"PI_SUBAGENT_NAME",
				"PI_SUBAGENT_AUTO_EXIT",
				"PI_SUBAGENT_EXTENSIONS",
				"PI_DENY_TOOLS",
			]) {
				assert.equal(delivered[key], "", `${key} must be blank for a root parent`);
			}

			// Lineage and grant keys must be absent, not blank: an empty PI_SUBAGENT_SPAWNABLE is a deny-all grant.
			for (const key of [
				"PI_SUBAGENT_SPAWNABLE",
				"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
				"PI_SUBAGENT_PARENT_SESSION",
				"PI_SUBAGENT_SESSION",
			]) {
				assert.equal(key in delivered, false, `${key} must be absent for a root parent`);
			}

			// The run's own root, then the caller's explicit env, win over the blanks and the defaults.
			assert.equal(delivered.PI_CODING_AGENT_DIR, ctx.configDir);
			assert.equal(delivered.PI_ARTIFACT_PROJECT_ROOT, join(scratch, "artifacts"));
			assert.equal(delivered.PI_SUBAGENT_HERDR_PLACEMENT, "tab");
			assert.equal(delivered.PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS, "0");

			// Every argument arrives as one word, the prompt unexpanded.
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
	// A Pi TUI screen as herdr-core's `read` returned it in a live run: transcript, a rule, the editor, a rule, the
	// footer (cwd, then usage and the model). Statuses that live scripts assert show in that footer.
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

void describe("live script launch names", () => {
	void it("uses lower-kebab 2-4 word machine handles in every scripted subagent launch", () => {
		const names = new Set<string>();
		const launchName = /call subagent with (?:agent: "[^"]+", )?name:? ["']([^"']+)["']/gi;

		for (const file of readdirSync(scriptsDir).filter((entry) => entry.endsWith(".mjs"))) {
			for (const match of readFileSync(join(scriptsDir, file), "utf8").matchAll(launchName)) {
				// Names built from template placeholders are not literal handles.
				if (!match[1].includes("${")) names.add(`${file}: ${match[1]}`);
			}
		}

		assert.ok(names.size > 20, `expected to find the scripted launch names, found ${names.size}`);

		for (const entry of names) {
			const name = entry.slice(entry.indexOf(": ") + 2);

			assert.match(name, MACHINE_HANDLE_PATTERN, entry);
			assert.ok(name.length <= MACHINE_HANDLE_MAX_LENGTH, entry);
		}
	});
});

void describe("live script polling", () => {
	let pollUntil: (
		step: () => number | undefined | Promise<number | undefined>,
		options: { timeoutMs: number; intervalMs: number },
	) => Promise<number | undefined>;

	beforeEach(async () => {
		({ pollUntil } = await import(`../scripts/live-test-poll.mjs?ts=${Date.now()}`));
	});

	void it("returns the first defined step result, including falsy values, sleeping the interval between attempts", async () => {
		const attemptTimes: number[] = [];

		const result = await pollUntil(
			() => {
				attemptTimes.push(Date.now());

				return attemptTimes.length < 3 ? undefined : 0;
			},
			{ timeoutMs: 5_000, intervalMs: 40 },
		);

		assert.equal(result, 0);
		assert.equal(attemptTimes.length, 3);

		for (let i = 1; i < attemptTimes.length; i++) {
			assert.ok(attemptTimes[i] - attemptTimes[i - 1] >= 35, "attempts must be spaced by the interval");
		}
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

	void it("stops after the timeout when the predicate never becomes ready", async () => {
		let calls = 0;
		const startedAt = Date.now();

		const result = await pollUntil(
			() => {
				calls += 1;

				return undefined;
			},
			{ timeoutMs: 120, intervalMs: 30 },
		);

		const elapsed = Date.now() - startedAt;

		assert.equal(result, undefined);
		assert.ok(calls >= 2 && calls <= 6, `unexpected attempt count ${calls}`);
		assert.ok(elapsed >= 120 && elapsed < 1_000, `elapsed ${elapsed}ms is outside the bounded window`);
	});

	void it("runs async steps one at a time", async () => {
		let running = 0;
		let overlapped = false;
		let calls = 0;

		await pollUntil(
			async () => {
				running += 1;
				overlapped ||= running > 1;
				await new Promise((done) => setTimeout(done, 15));
				running -= 1;
				calls += 1;

				return calls < 3 ? undefined : calls;
			},
			{ timeoutMs: 5_000, intervalMs: 1 },
		);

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

void describe("live verified fan-out verifier contract", () => {
	void it("carries models-store.json into the isolated private config so store-only endpoints resolve", () => {
		// Fake credentials and a fake provider throughout: the launch ref names
		// a model the store does not list, so the launch preflight fails closed
		// before any worktree, candidate, or backend call, after the private
		// config dir was created. PI_SUBAGENT_KEEP_E2E_TMP keeps that dir for
		// inspection; this test owns and removes the scratch root.
		const scratch = mkdtempSync(join(tmpdir(), "vf-config-probe-"));

		try {
			const bin = join(scratch, "bin");
			const scratchTmp = join(scratch, "tmp");
			const sourceConfig = join(scratch, "source-config");
			mkdirSync(bin);
			mkdirSync(scratchTmp);
			mkdirSync(sourceConfig);
			// The fixture repo step needs git; nothing else on PATH is reachable.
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

			const result = spawnSync(process.execPath, [join(scriptsDir, "test-e2e-live-verified-fanout.mjs")], {
				encoding: "utf8",
				timeout: SPAWN_TIMEOUT_MS,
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

			// The isolated config keeps a private copy of every resolver input,
			// including the store-only endpoint source, at owner-only modes.
			const keptRoot = readdirSync(scratchTmp).find((entry) => entry.startsWith("pi-vf-e2e-"));

			assert.ok(keptRoot, "kept tmp root not found");

			const configDir = join(scratchTmp, keptRoot, "agent");

			assert.equal(statSync(configDir).mode & 0o777, 0o700);

			for (const name of ["auth.json", "models.json", "settings.json", "models-store.json"]) {
				assert.equal(statSync(join(configDir, name)).mode & 0o777, 0o600, name);
			}

			assert.match(readFileSync(join(configDir, "models-store.json"), "utf8"), /fakeprov/);

			// Resolve a model that exists only in the copied store. Resolution is
			// local config reading, not a capability probe or backend request.
			const resolverUrl = new URL("../src/vf/verifier-profile.ts", import.meta.url).href;

			const resolveProbe = spawnSync(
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
					encoding: "utf8",
					timeout: SPAWN_TIMEOUT_MS,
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

	void it("needs an explicit verifier model only once the live opt-in is present, and fails before creating resources", () => {
		const script = "test-e2e-live-verified-fanout.mjs";

		const noOptIn = runLiveScriptWithoutModel(script);

		assert.notEqual(noOptIn.status, 0);
		assert.match(noOptIn.output, /PI_SUBAGENT_ALLOW_VERIFIED_E2E=1/);
		assert.deepEqual(noOptIn.leftovers, []);

		const optedIn = runLiveScriptWithoutModel(script, {
			PI_SUBAGENT_ALLOW_VERIFIED_E2E: "1",
			PI_SUBAGENT_VF_E2E_MODEL: "vendor/candidate-x:high",
		});

		assert.notEqual(optedIn.status, 0);
		assert.match(optedIn.output, /PI_SUBAGENT_VF_E2E_VERIFIER_MODEL/);
		assert.deepEqual(optedIn.leftovers, []);

		const noCandidate = runLiveScriptWithoutModel(script, {
			PI_SUBAGENT_ALLOW_VERIFIED_E2E: "1",
			PI_SUBAGENT_VF_E2E_VERIFIER_MODEL: "vendor/verifier-x",
		});

		assert.notEqual(noCandidate.status, 0);
		assert.match(noCandidate.output, /PI_SUBAGENT_LIVE_MODEL/);
		assert.deepEqual(noCandidate.leftovers, []);
	});
});
