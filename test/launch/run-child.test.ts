import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, createTestDir, describe, it, readFileSync, rmSync } from "../support/index.ts";
import { PANE_IDENTITY_ENV_PATTERNS } from "../../src/launch/child-env.ts";
import { writeEnvCapsule } from "../../src/launch/env-capsule.ts";

const LAUNCHER_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "launch", "run-child.mjs");

function runLauncher(capsule: Parameters<typeof writeEnvCapsule>[0], paneEnv: Record<string, string>) {
	const root = createTestDir();
	const capsulePath = writeEnvCapsule(capsule, root);

	const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
		env: paneEnv,
		encoding: "utf8",
		timeout: 30_000,
	});

	return { result, capsulePath, root };
}

interface ChildCommand {
	command: string;
	args: string[];
}

function envDumpCommand(outFile: string): ChildCommand {
	return {
		command: process.execPath,
		args: ["-e", "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.env))", outFile],
	};
}

void describe("run-child launcher", () => {
	void it("merges parent snapshot, pane identity, and overrides in precedence order", () => {
		const outFile = join(createTestDir(), "env.json");

		const { result, capsulePath, root } = runLauncher(
			{
				...envDumpCommand(outFile),
				parentEnv: { PARENT_VAR: "parent", OPENCODE_API_KEY: "sk-parent" },
				overrides: { PARENT_VAR: "overridden", PI_SUBAGENT_NAME: "child" },
				paneIdentityKeys: [...PANE_IDENTITY_ENV_PATTERNS],
			},
			{
				ZELLIJ_PANE_ID: "9",
				TERM: "screen-256color",
				DAEMON_VAR: "daemon",
				PATH: process.env.PATH ?? "/usr/bin",
			},
		);

		assert.equal(result.error, undefined, result.stderr);
		assert.equal(result.status, 0, result.stderr);
		const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(childEnv.PARENT_VAR, "overridden", "overrides must beat the parent snapshot");
		assert.equal(childEnv.OPENCODE_API_KEY, "sk-parent", "ambient parent env must reach the child");
		assert.equal(childEnv.ZELLIJ_PANE_ID, "9", "pane identity must come from the pane shell env");
		assert.equal(childEnv.TERM, "screen-256color");
		assert.equal(childEnv.DAEMON_VAR, undefined, "non-identity pane env must not leak into the child");
		assert.equal(childEnv.PI_SUBAGENT_NAME, "child");
		assert.equal(childEnv.PI_SUBAGENT_SURFACE, undefined, "surface derivation must stay off unless asked");
		assert.equal(existsSync(capsulePath), false, "capsule must be unlinked after read");
		rmSync(root, { recursive: true, force: true });
	});

	void it("takes the herdr-core terminal identity from the child's own terminal", () => {
		const outFile = join(createTestDir(), "env.json");

		const { result, root } = runLauncher(
			{
				...envDumpCommand(outFile),
				parentEnv: { HC_TERMINAL_ID: "t1", HC_SCOPE: "parent-scope", HC_TERMINAL_SOCKET: "/run/hc.sock" },
				overrides: {},
				paneIdentityKeys: [...PANE_IDENTITY_ENV_PATTERNS],
			},
			{
				HC_TERMINAL_ID: "t7",
				HC_SCOPE: "child-scope",
				HC_TERMINAL_SOCKET: "/run/hc.sock",
				PATH: process.env.PATH ?? "/usr/bin",
			},
		);

		assert.equal(result.status, 0, result.stderr);
		const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
		// A parent's id here would make the child's own subagents children of the parent's terminal.
		assert.equal(childEnv.HC_TERMINAL_ID, "t7");
		assert.equal(childEnv.HC_SCOPE, "child-scope");
		rmSync(root, { recursive: true, force: true });
	});

	void it("keeps surface derivation off when the pane carries no usable ZELLIJ pane id", () => {
		for (const zellijPaneId of [undefined, ""]) {
			const dir = createTestDir();
			const outFile = join(dir, "env.json");
			const baseEnv = { PATH: process.env.PATH ?? "/usr/bin" };
			const paneEnv = zellijPaneId === undefined ? baseEnv : { ...baseEnv, ZELLIJ_PANE_ID: zellijPaneId };

			const { result, root } = runLauncher(
				{
					...envDumpCommand(outFile),
					parentEnv: {},
					overrides: {},
					paneIdentityKeys: [],
					deriveZellijPaneSurface: true,
				},
				paneEnv,
			);

			assert.equal(result.status, 0, result.stderr);
			const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
			assert.equal(
				childEnv.PI_SUBAGENT_SURFACE,
				undefined,
				`ZELLIJ_PANE_ID=${JSON.stringify(zellijPaneId)} must not yield a derived surface`,
			);
			rmSync(dir, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});

	void it("drops env entries that cannot round-trip through execve without crashing", () => {
		const dir = createTestDir();
		const capsuleDir = join(dir, "pi-subagent-env-nul");
		mkdirSync(capsuleDir);
		const outFile = join(dir, "env.json");
		const capsulePath = join(capsuleDir, "capsule.json");

		writeFileSync(
			capsulePath,
			JSON.stringify({
				...envDumpCommand(outFile),
				parentEnv: { "BAD\u0000KEY": "v", "BAD=KEY": "v", GOOD_KEY: "ok" },
				overrides: {},
				paneIdentityKeys: [],
			}),
		);

		const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			encoding: "utf8",
			timeout: 30_000,
		});

		assert.equal(result.status, 0, result.stderr);
		const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(childEnv.GOOD_KEY, "ok");
		assert.equal(childEnv.BAD, undefined, "an unspawnable key must be dropped, not truncated");
		rmSync(dir, { recursive: true, force: true });
	});

	void it("derives PI_SUBAGENT_SURFACE from the child pane when asked", () => {
		const dir = createTestDir();
		const outFile = join(dir, "env.json");
		const processIdFile = join(dir, "launcher.pid");

		const { result, root } = runLauncher(
			{
				command: process.execPath,
				args: [
					"-e",
					"const fs=require('node:fs'); fs.writeFileSync(process.argv[1], JSON.stringify({ env: process.env, launcherPid: fs.readFileSync(process.argv[2], 'utf8') }))",
					outFile,
					processIdFile,
				],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [...PANE_IDENTITY_ENV_PATTERNS],
				processIdFile,
				deriveZellijPaneSurface: true,
			},
			{ ZELLIJ_PANE_ID: "42", PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 0, result.stderr);
		const observed = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(observed.env.PI_SUBAGENT_SURFACE, "pane:42");
		assert.match(observed.launcherPid, /^\d+\n$/);
		assert.equal(existsSync(processIdFile), false);
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	});

	void it("propagates the child exit code", () => {
		const { result, root } = runLauncher(
			{
				command: process.execPath,
				args: ["-e", "process.exit(42)"],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 42);
		rmSync(root, { recursive: true, force: true });
	});

	void it("pipes the capsule's stdin text to the child and closes its input", () => {
		const outFile = join(createTestDir(), "stdin.txt");

		const { result, root } = runLauncher(
			{
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync(process.argv[1], require('node:fs').readFileSync(0))", outFile],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				stdinText: "Resume with this follow-up.\n",
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 0, result.stderr);
		assert.equal(readFileSync(outFile, "utf8"), "Resume with this follow-up.\n");
		rmSync(root, { recursive: true, force: true });
	});

	void it("gives the child no input with stdinIgnore, not the launcher's own", () => {
		const outFile = join(createTestDir(), "stdin.txt");
		const root = createTestDir();

		const capsulePath = writeEnvCapsule(
			{
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync(process.argv[1], require('node:fs').readFileSync(0))", outFile],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				stdinIgnore: true,
			},
			root,
		);

		const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			encoding: "utf8",
			input: "typed into the launcher's terminal",
			timeout: 30_000,
		});

		assert.equal(result.status, 0, result.stderr);
		assert.equal(readFileSync(outFile, "utf8"), "");
		rmSync(root, { recursive: true, force: true });
	});

	for (const { forwardSignals, expected } of [
		{ forwardSignals: false, expected: "1" },
		{ forwardSignals: undefined, expected: "2" },
	]) {
		void it(`delivers a group SIGTERM to the child ${expected === "1" ? "once without forwarding" : "twice when forwarding"}`, async () => {
			const dir = createTestDir();
			const countFile = join(dir, "count.txt");

			// The child counts SIGTERMs for a moment, records the count and exits as Pi does after its shutdown.
			const childScript =
				"let n = 0; process.on('SIGTERM', () => { if (++n === 1) setTimeout(() => { require('node:fs').writeFileSync(process.argv[1], String(n)); process.exit(143); }, 300); }); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);";

			const capsule: Parameters<typeof writeEnvCapsule>[0] = {
				command: process.execPath,
				args: ["-e", childScript, countFile],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
			};

			if (forwardSignals !== undefined) capsule.forwardSignals = forwardSignals;
			const capsulePath = writeEnvCapsule(capsule, dir);

			// Its own process group, as a herdr-core terminal gives its program.
			const launcher = spawn(process.execPath, [LAUNCHER_PATH, capsulePath], {
				detached: true,
				env: { PATH: process.env.PATH ?? "/usr/bin" },
				stdio: ["ignore", "pipe", "pipe"],
			});

			const exited = once(launcher, "exit");
			const [ready] = await once(launcher.stdout, "data");
			assert.match(String(ready), /ready/);
			assert.ok(launcher.pid);

			process.kill(-launcher.pid, "SIGTERM");
			const [code] = await exited;

			assert.equal(readFileSync(countFile, "utf8"), expected);
			assert.equal(code, 143, "the launcher outlives the signal and mirrors the child's exit");
			rmSync(dir, { recursive: true, force: true });
		});
	}

	void it("starts the child only once the parent opens the start gate", async () => {
		const dir = createTestDir();
		const ranFile = join(dir, "ran");
		const gateFile = join(createTestDir(), "open");

		const capsulePath = writeEnvCapsule(
			{
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync(process.argv[1], String(Date.now()))", ranFile],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				startGateFile: gateFile,
				startGateTimeoutMs: 10_000,
			},
			dir,
		);

		const launcher = spawn(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			stdio: "ignore",
		});

		const exited = once(launcher, "exit");

		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(existsSync(ranFile), false, "the child waits for the gate");
		const openedAt = Date.now();
		writeFileSync(gateFile, "");
		const [code] = await exited;

		assert.equal(code, 0);
		assert.ok(Number(readFileSync(ranFile, "utf8")) >= openedAt, "the child ran after the gate opened");
		assert.equal(existsSync(gateFile), false, "the launcher consumes the gate");
	});

	void it("exits without starting the child when the start gate stays shut past its deadline", () => {
		const dir = createTestDir();
		const ranFile = join(dir, "ran");

		const { result, root } = runLauncher(
			{
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", ranFile],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				startGateFile: join(dir, "never-opened"),
				startGateTimeoutMs: 300,
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 3);
		assert.match(result.stderr, /did not open the start gate in time; the child was not started/);
		assert.equal(existsSync(ranFile), false);
		rmSync(root, { recursive: true, force: true });
	});

	void it("exits without starting the child on a signal that arrives before the start gate opens", async () => {
		const dir = createTestDir();
		const ranFile = join(dir, "ran");
		const gateFile = join(createTestDir(), "open");

		const capsulePath = writeEnvCapsule(
			{
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", ranFile],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				forwardSignals: false,
				startGateFile: gateFile,
				startGateTimeoutMs: 10_000,
			},
			dir,
		);

		const launcher = spawn(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			stdio: "ignore",
		});

		const exited = once(launcher, "exit");

		await new Promise((resolve) => setTimeout(resolve, 300));
		launcher.kill("SIGTERM");
		const [code] = await exited;
		writeFileSync(gateFile, "");
		await new Promise((resolve) => setTimeout(resolve, 200));

		assert.equal(code, 143);
		assert.equal(existsSync(ranFile), false);
	});

	void it("exits without starting the child when it read its capsule but cannot remove it", () => {
		// A parent that took the capsule back between the launcher's read and its removal leaves it unable to remove it.
		const dir = createTestDir();
		const ranFile = join(dir, "ran");

		const capsulePath = writeEnvCapsule(
			{
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", ranFile],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
			},
			dir,
		);

		chmodSync(dirname(capsulePath), 0o500);

		try {
			const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
				env: { PATH: process.env.PATH ?? "/usr/bin" },
				encoding: "utf8",
				timeout: 30_000,
			});

			assert.equal(result.status, 2);
			assert.match(result.stderr, /cannot read capsule/);
			assert.equal(existsSync(ranFile), false);
		} finally {
			chmodSync(dirname(capsulePath), 0o700);
		}
	});

	void it("mirrors a child's uncatchable SIGKILL termination", () => {
		// The launcher can re-raise SIGKILL even though it cannot install a handler for it.
		const { result, root } = runLauncher(
			{
				command: process.execPath,
				args: ["-e", "process.kill(process.pid, 'SIGKILL')"],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.signal, "SIGKILL");
		assert.equal(result.status, null);
		rmSync(root, { recursive: true, force: true });
	});

	void it("exits with an error and no crash when the capsule is missing", () => {
		const result = spawnSync(process.execPath, [LAUNCHER_PATH, "/nonexistent/capsule.json"], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			encoding: "utf8",
			timeout: 30_000,
		});

		assert.equal(result.status, 2);
		assert.match(result.stderr, /cannot read capsule/);
	});

	void it("exits with an error when no capsule path is given", () => {
		const result = spawnSync(process.execPath, [LAUNCHER_PATH], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			encoding: "utf8",
			timeout: 30_000,
		});

		assert.equal(result.status, 2);
		assert.match(result.stderr, /missing capsule path/);
	});

	void it("mirrors child termination by signal", () => {
		const { result, root } = runLauncher(
			{
				command: process.execPath,
				args: ["-e", "process.kill(process.pid, 'SIGTERM')"],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.signal, "SIGTERM");
		assert.notEqual(result.status, 0);
		rmSync(root, { recursive: true, force: true });
	});

	void it("unlinks a malformed capsule before exiting with an error", () => {
		const dir = join(tmpdir(), `pi-subagent-env-badcaps-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(dir, { recursive: true });
		const capsulePath = join(dir, "capsule.json");
		writeFileSync(capsulePath, "{ not valid json", { mode: 0o600 });

		const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			encoding: "utf8",
			timeout: 30_000,
		});

		assert.equal(result.status, 2);
		assert.equal(existsSync(capsulePath), false, "malformed capsule must still be consumed");
		rmSync(dir, { recursive: true, force: true });
	});

	void it("drops env keys that cannot round-trip through execve", () => {
		const outFile = join(createTestDir(), "env.json");

		const { result, root } = runLauncher(
			{
				...envDumpCommand(outFile),
				parentEnv: { "BAD=KEY": "v", FINE_KEY: "ok" },
				overrides: {},
				paneIdentityKeys: [],
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 0, result.stderr);
		const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(childEnv["BAD=KEY"], undefined);
		assert.equal(childEnv.FINE_KEY, "ok");
		rmSync(root, { recursive: true, force: true });
	});

	void it("matches multi-star pane identity patterns segment by segment", () => {
		const outFile = join(createTestDir(), "env.json");

		const { result, root } = runLauncher(
			{
				...envDumpCommand(outFile),
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: ["HERDR_*_TAB", "HERDR_*WORK*ID", "*MIDDLE*", "A*B*B*D"],
			},
			{
				PATH: process.env.PATH ?? "/usr/bin",
				HERDR_A_TAB: "picked-suffix",
				HERDR_ABCWORKDEFID: "picked-middle",
				SEE_MIDDLE_NOW: "picked-wrapped",
				ABCD: "overlapping-middle-segments",
				ABBCD: "distinct-middle-segments",
				HERDR_TAB: "missing-middle-segment",
				HERDR_ABCWORKX: "middle-without-suffix",
				UNRELATED: "ignored",
			},
		);

		assert.equal(result.status, 0, result.stderr);
		const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(childEnv.HERDR_A_TAB, "picked-suffix");
		assert.equal(childEnv.HERDR_ABCWORKDEFID, "picked-middle");
		assert.equal(childEnv.SEE_MIDDLE_NOW, "picked-wrapped");
		assert.equal(childEnv.ABCD, undefined, "each middle segment must consume a distinct occurrence");
		assert.equal(childEnv.ABBCD, "distinct-middle-segments");
		assert.equal(childEnv.HERDR_TAB, undefined, "a name missing a middle segment must not match");
		assert.equal(childEnv.HERDR_ABCWORKX, undefined, "a name without the pattern's suffix must not match");
		assert.equal(childEnv.UNRELATED, undefined);
		rmSync(root, { recursive: true, force: true });
	});

	void it("anchors a starless pattern to the exact name and stars to their segment edges", () => {
		const outFile = join(createTestDir(), "env.json");

		const { result, root } = runLauncher(
			{
				...envDumpCommand(outFile),
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: ["TERM", "HERDR_*_TAB"],
			},
			{
				PATH: process.env.PATH ?? "/usr/bin",
				TERM: "picked-exact",
				TERM_EXTENSION: "prefix-extension",
				XHERDR_A_TAB: "must-not-match-prefix",
				HERDR_A_TABX: "must-not-match-suffix",
			},
		);

		assert.equal(result.status, 0, result.stderr);
		const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(childEnv.TERM, "picked-exact");
		assert.equal(childEnv.TERM_EXTENSION, undefined, "a starless pattern is not a prefix match");
		assert.equal(childEnv.XHERDR_A_TAB, undefined, "the first segment is anchored at the name's start");
		assert.equal(childEnv.HERDR_A_TABX, undefined, "the last segment is anchored at the name's end");
		rmSync(root, { recursive: true, force: true });
	});

	void it("treats a non-array paneIdentityKeys capsule field as no patterns", () => {
		const dir = createTestDir();
		const capsuleDir = join(dir, "pi-subagent-env-badpatterns");
		mkdirSync(capsuleDir);
		const outFile = join(dir, "env.json");
		const capsulePath = join(capsuleDir, "capsule.json");

		writeFileSync(
			capsulePath,
			JSON.stringify({
				...envDumpCommand(outFile),
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: "ZELLIJ*",
			}),
		);

		const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: { PATH: process.env.PATH ?? "/usr/bin", ZELLIJ_PANE_ID: "7" },
			encoding: "utf8",
			timeout: 30_000,
		});

		assert.equal(result.status, 0, result.stderr);
		const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(childEnv.ZELLIJ_PANE_ID, undefined, "a malformed pattern list must not pick pane identity");
		rmSync(dir, { recursive: true, force: true });
	});

	void it("picks only non-empty string pane values and ignores non-string patterns", () => {
		const dir = createTestDir();
		const capsuleDir = join(dir, "pi-subagent-env-raw");
		mkdirSync(capsuleDir);
		const outFile = join(dir, "env.json");
		const capsulePath = join(capsuleDir, "capsule.json");

		// Raw capsule with a non-string pattern entry; the launcher validates it itself.
		writeFileSync(
			capsulePath,
			JSON.stringify({
				...envDumpCommand(outFile),
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: ["TERM", 7, "EMPTY_VAR"],
			}),
		);

		const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: {
				PATH: process.env.PATH ?? "/usr/bin",
				TERM: "screen-256color",
				EMPTY_VAR: "",
			},
			encoding: "utf8",
			timeout: 30_000,
		});

		assert.equal(result.status, 0, result.stderr);
		const childEnv = JSON.parse(readFileSync(outFile, "utf8"));
		assert.equal(childEnv.TERM, "screen-256color");
		assert.equal(childEnv.EMPTY_VAR, undefined, "an empty pane value must not be picked");
		rmSync(dir, { recursive: true, force: true });
	});

	void it("spawns the child in the capsule's working directory", () => {
		const cwd = createTestDir();
		const outFile = join(createTestDir(), "env.json");

		const { result, root } = runLauncher(
			{
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync(process.argv[1], process.cwd())", outFile],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				cwd,
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 0, result.stderr);
		assert.equal(readFileSync(outFile, "utf8"), cwd);
		rmSync(root, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	void it("ignores a non-string truthy processIdFile from the untrusted capsule", () => {
		const dir = createTestDir();
		const capsuleDir = join(dir, "pi-subagent-env-raw");
		mkdirSync(capsuleDir);
		const outFile = join(dir, "env.json");
		const capsulePath = join(capsuleDir, "capsule.json");

		// Raw capsule: the launcher must validate capsule fields itself.
		writeFileSync(
			capsulePath,
			JSON.stringify({
				...envDumpCommand(outFile),
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				processIdFile: 7,
			}),
		);

		const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			encoding: "utf8",
			timeout: 30_000,
		});

		assert.equal(result.status, 0, result.stderr);
		assert.equal(existsSync(outFile), true, "the child must still run");
		rmSync(dir, { recursive: true, force: true });
	});

	void it("reports a spawn failure and clears the pid file instead of crashing", () => {
		const dir = createTestDir();
		const processIdFile = join(dir, "launcher.pid");

		const { result, root } = runLauncher(
			{
				command: join(dir, "no-such-binary"),
				args: [],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				processIdFile,
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /run-child:/);
		assert.equal(existsSync(processIdFile), false, "a failed spawn must clear the pid file");
		rmSync(root, { recursive: true, force: true });
	});

	void it("acknowledges a started child in the spawned marker and leaves no failure marker", () => {
		const dir = createTestDir();
		const spawnedFile = join(dir, "done.txt.spawned");
		const spawnFailedFile = join(dir, "done.txt.spawn-failed");

		const { result, root } = runLauncher(
			{
				command: process.execPath,
				args: ["-e", "process.exit(0)"],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				spawnedFile,
				spawnFailedFile,
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 0, result.stderr);
		assert.match(readFileSync(spawnedFile, "utf8"), /^\d+\n$/, "the marker holds the child's pid");
		assert.equal(existsSync(spawnFailedFile), false);
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	});

	void it("reports a child that never started in the spawn-failed marker, with the error", () => {
		const dir = createTestDir();
		const spawnedFile = join(dir, "done.txt.spawned");
		const spawnFailedFile = join(dir, "done.txt.spawn-failed");

		const { result, root } = runLauncher(
			{
				command: join(dir, "no-such-binary"),
				args: [],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
				spawnedFile,
				spawnFailedFile,
			},
			{ PATH: process.env.PATH ?? "/usr/bin" },
		);

		assert.equal(result.status, 1, result.stderr);
		assert.match(readFileSync(spawnFailedFile, "utf8"), /ENOENT/);
		assert.equal(existsSync(spawnedFile), false, "a child that never started is not acknowledged");
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	});

	void it("consumes the capsule even when its directory holds other files", () => {
		const dir = createTestDir();

		const capsulePath = writeEnvCapsule(
			{
				command: process.execPath,
				args: ["-e", "process.exit(0)"],
				parentEnv: {},
				overrides: {},
				paneIdentityKeys: [],
			},
			dir,
		);

		// A sibling file keeps the capsule directory from being removed after the unlink.
		writeFileSync(join(dirname(capsulePath), "sibling.txt"), "blocks the dir removal");

		const result = spawnSync(process.execPath, [LAUNCHER_PATH, capsulePath], {
			env: { PATH: process.env.PATH ?? "/usr/bin" },
			encoding: "utf8",
			timeout: 30_000,
		});

		assert.equal(result.status, 0, result.stderr);
		assert.equal(existsSync(capsulePath), false, "capsule must still be consumed");
		rmSync(dir, { recursive: true, force: true });
	});
});
