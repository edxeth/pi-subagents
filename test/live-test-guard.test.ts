import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

let releases: Array<() => void> = [];

let testDir = "";

let acquireLiveWindowLock: (scriptName: string) => () => void;

let requireLiveWindowOptIn: (scriptName: string) => void;

beforeEach(async () => {
	testDir = mkdtempSync(join(tmpdir(), "live-test-guard-"));
	process.env.PI_SUBAGENT_LIVE_LOCK_PATH = join(testDir, "window.lock");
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
 * an empty PATH hides `pi`, `tmux`, and `herdr`, and HOME/TMPDIR point at a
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

	beforeEach(async () => {
		config = await import(`../scripts/live-test-config.mjs?ts=${Date.now()}`);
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
		for (const script of ["test-e2e-live-blocking.mjs", "test-e2e-live-mix-blocking.mjs"]) {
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
		for (const script of ["test-live-herdr-pi.mjs", "test-live-herdr-timeout-wrap-up.mjs", "test-live-herdr-mux.mjs"]) {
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
