import { mkdirSync, readdirSync, realpathSync } from "node:fs";
import { once } from "node:events";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
import type { PersistedSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	existsSync,
	herdrCoreCalls,
	it,
	join,
	rmSync,
	readFileSync,
	writeExecutable,
	useOnlyFakeHerdrCore,
	writeFileSync,
} from "../support/index.ts";

const savedPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;

async function readNonEmptyFileEventually(path: string): Promise<string> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (existsSync(path)) {
			const value = readFileSync(path, "utf8");

			if (value) return value;
		}

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous delay so the 1s budget bounds the wait.
		await new Promise((resolve) => setTimeout(resolve, 10));
	}

	throw new Error(`Timed out waiting for ${path}`);
}

function makeMetadata(dir: string): PersistedSubagentLaunchMetadata {
	return {
		version: 1,
		timestamp: new Date().toISOString(),
		name: "timeout-child",
		agent: "scout",
		mode: "background",
		sessionMode: "fork",
		autoExit: false,
		parentClosePolicy: "terminate",
		async: true,
		modelRef: "test/model:off",
		denyTools: [],
		spawnBudget: 2,
		spawnableAgents: true,
		noContextFiles: false,
		noSession: true,
		agentConfigDir: dir,
		cwd: dir,
		boundarySystemPrompt: true,
		timeout: 10,
		timeoutWarnThreshold: "80%",
		messageFrom: "-children",
	};
}

function makeRunning(dir: string, sessionFile: string): RunningSubagent {
	const startTime = Date.now() - 8_000;

	return {
		id: "timeout-child",
		name: "timeout-child",
		task: "Do the long task",
		agent: "scout",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		autoExit: false,
		noSession: true,
		startTime,
		sessionFile,
		timeoutBudget: { timeoutSeconds: 10 },
		timeoutWarnThreshold: 80,
		timeoutWrapUp: { kind: "timeout", seconds: 10, threshold: 80 },
		modelRef: "test/model:off",
		launchMetadata: makeMetadata(dir),
	};
}

void describe("timeout wrap-up restart", () => {
	afterEach(() => {
		if (savedPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = savedPiCommand;
	});

	void it("restarts the same background session with the original deadline and a report-only prompt", async () => {
		const dir = createTestDir();
		const stdinFile = join(dir, "stdin.txt");
		const envFile = join(dir, "env.txt");
		const argvFile = join(dir, "argv.txt");
		const cwdFile = join(dir, "cwd.txt");
		const groupFile = join(dir, "group.txt");

		// Record process-group ownership while the child is alive. Signal zero
		// avoids a dependency on ps and a race with the parent's observation.
		const pi = writeExecutable(
			dir,
			"capture-pi.cjs",
			`#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(envFile)}, [process.env.PI_SUBAGENT_TIMEOUT_STARTED_AT, process.env.PI_SUBAGENT_TIMEOUT_WRAP_UP, process.env.PI_SUBAGENT_AUTO_EXIT, process.env.PI_SUBAGENT_SPAWN_BUDGET, process.env.PI_SUBAGENT_MESSAGE_TO, process.env.PI_SUBAGENT_MESSAGE_FROM].join("|"));
writeFileSync(${JSON.stringify(argvFile)}, process.argv.slice(2).join("\\n") + "\\n");
writeFileSync(${JSON.stringify(cwdFile)}, process.cwd());
let ownsGroup = true;
try { process.kill(-process.pid, 0); }
catch (error) {
  if (error.code !== "ESRCH") throw error;
  ownsGroup = false;
}
writeFileSync(${JSON.stringify(groupFile)}, String(ownsGroup));
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { prompt += chunk; });
process.stdin.on("end", () => writeFileSync(${JSON.stringify(stdinFile)}, prompt));
`,
		);

		process.env.PI_SUBAGENT_PI_COMMAND = pi;

		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
		);
		const running = makeRunning(dir, sessionFile);

		await restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 });
		assert.ok(running.childProcess);
		// The wrap-up child is spawned detached and unref()d by design; an unref'd
		// child's "exit" event does not keep the event loop alive, so once the stdio
		// pipes close the loop can drain before "exit" is delivered and node:test
		// cancels this still-pending test (suite-order dependent). The test owns the
		// wait, so it re-arms the handle: ref() is the documented counterpart of unref().
		running.childProcess.ref();
		await once(running.childProcess, "exit");

		assert.equal(
			await readNonEmptyFileEventually(envFile),
			`${running.startTime}|1|1|0|parent, children|-children`,
			"the continuation must keep the original clock, force auto-exit, revoke spawning, and keep the launch's message rules",
		);
		assert.equal(
			await readNonEmptyFileEventually(cwdFile),
			realpathSync(dir),
			"the continuation keeps its launch directory",
		);
		assert.equal(
			await readNonEmptyFileEventually(groupFile),
			"true",
			"the continuation owns a process group that the parent can stop independently",
		);
		const argv = await readNonEmptyFileEventually(argvFile);
		assert.match(argv, /--session/);
		assert.match(argv, new RegExp(sessionFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.doesNotMatch(argv, /--no-session/);

		const prompt = await readNonEmptyFileEventually(stdinFile);
		assert.match(prompt, /process restart.*does not reset/i);
		assert.match(prompt, /conversation inherited or forked.*consumed zero seconds/i);
		assert.match(prompt, /elapsed and remaining values.*authoritative/i);
		assert.match(prompt, /interrupted your previous active operation/i);
		assert.match(prompt, /Do not retry.*tool/i);
		assert.match(prompt, /Report your result now/i);
	});

	void it("keeps the tail of the wrap-up child's output while the parent owns its streams", async () => {
		const dir = createTestDir();

		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"chatty-pi",
			`#!/usr/bin/env bash
cat > /dev/null
echo "report on stdout"
echo "warning on stderr" >&2
`,
		);

		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: dir })}\n`);
		const running = makeRunning(dir, sessionFile);

		await restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 });
		assert.ok(running.childProcess);
		// See the restart test above: the detached, unref'd child must be re-armed for the wait.
		running.childProcess.ref();
		// `close` follows `exit` once both output pipes have drained, so the tails are complete.
		await once(running.childProcess, "close");

		assert.match(running.stdoutTail ?? "", /report on stdout/);
		assert.match(running.stderrTail ?? "", /warning on stderr/);
	});

	void it("leaves the output of a wrap-up child that outlives its parent unpiped", async () => {
		const dir = createTestDir();
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "quiet-pi", "#!/usr/bin/env bash\ncat > /dev/null\n");
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: dir })}\n`);
		const running = { ...makeRunning(dir, sessionFile), parentClosePolicy: "continue" as const };

		await restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 });
		assert.ok(running.childProcess);
		running.childProcess.ref();
		await once(running.childProcess, "exit");

		assert.equal(running.childProcess.stdout, null);
		assert.equal(running.childProcess.stderr, null);
		assert.equal(running.stdoutTail, undefined);
	});

	void it("restarts a continue child in a herdr-core terminal that outlives its parent", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		// A refused send ends the restart right after the surface exists, which is all this test needs.
		process.env.FAKE_HC_SEND_EXIT = "9";
		const sessionFile = join(dir, "interactive-child.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
		);

		const running = {
			...makeRunning(dir, sessionFile),
			mode: "interactive" as const,
			parentClosePolicy: "continue" as const,
		};

		const metadata = running.launchMetadata;
		assert.ok(metadata, "the interactive wrap-up runs with persisted launch metadata");
		running.launchMetadata = { ...metadata, mode: "interactive" };

		await assert.rejects(
			restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 }),
			/herdr-core send t7 failed: send refused/,
		);

		const calls = herdrCoreCalls(logFile);
		assert.ok(
			calls.some((line) =>
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+ --outlive-parent$/.test(line),
			),
			calls.join("\n"),
		);
		assert.deepEqual(calls.slice(-2), ["kill t7", "rm t7"], "the partially started child terminal must be closed");
	});

	void it("reports a failed close of the wrap-up surface with the send error", async () => {
		const dir = createTestDir();
		useOnlyFakeHerdrCore(dir);
		process.env.FAKE_HC_SEND_EXIT = "9";
		process.env.FAKE_HC_KILL_EXIT = "1";
		process.env.FAKE_HC_KILL_KIND = "internal";
		const sessionFile = join(dir, "interactive-child.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
		);
		const running = { ...makeRunning(dir, sessionFile), mode: "interactive" as const };
		const metadata = running.launchMetadata;
		assert.ok(metadata, "the interactive wrap-up runs with persisted launch metadata");
		running.launchMetadata = { ...metadata, mode: "interactive" };

		await assert.rejects(
			restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 }),
			/herdr-core send t7 failed: send refused; closing the wrap-up surface t7 also failed: herdr-core kill t7 failed: kill refused/,
		);
		assert.equal(running.timeoutKillFailed, true, "a surface that may still run keeps its stop unproven");
	});

	void it("closes an interactive pane when restart fails after surface creation", async () => {
		const dir = createTestDir();
		const capsuleRoot = join(dir, "capsules");
		mkdirSync(capsuleRoot, { recursive: true });
		const binDir = dir;
		const tmuxLog = join(dir, "tmux.log");
		writeFileSync(tmuxLog, "");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\n' "$*" >> "${tmuxLog}"
case "$1" in
  new-window) printf '%%42\n' ;;
  send-keys) exit 1 ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalShell = process.env.SHELL;
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.SHELL = "/bin/sh";
		const originalCapsuleDir = process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
		process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;

		try {
			const sessionFile = join(dir, "interactive-child.jsonl");
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
			);
			const running = makeRunning(dir, sessionFile);
			running.mode = "interactive";

			const metadata = running.launchMetadata;
			assert.ok(metadata, "the interactive wrap-up runs with persisted launch metadata");
			running.launchMetadata = { ...metadata, mode: "interactive" };

			await assert.rejects(
				restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 }),
				/send-keys|Command failed|tmux/i,
			);

			const log = readFileSync(tmuxLog, "utf8");
			assert.match(log, /new-window/);
			assert.match(log, /kill-pane -t %42/, "a partially created wrap-up pane must be closed on launch failure");
			assert.equal(
				existsSync(capsuleRoot) ? readdirSync(capsuleRoot).length : 0,
				0,
				"an unconsumed launch capsule must not survive a failed wrap-up delivery",
			);
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;

			if (originalCapsuleDir === undefined) delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
			else process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = originalCapsuleDir;
		}
	});

	void it("aborts a wrap-up restart whose shell-ready wait crosses an abort", async () => {
		const dir = createTestDir();
		const capsuleRoot = join(dir, "capsules");
		mkdirSync(capsuleRoot, { recursive: true });
		const binDir = dir;
		const tmuxLog = join(dir, "tmux.log");
		writeFileSync(tmuxLog, "");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\n' "$*" >> "${tmuxLog}"
case "$1" in
  new-window) printf '%%42\n' ;;
  send-keys) exit 0 ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalShell = process.env.SHELL;
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.SHELL = "/bin/sh";
		const originalCapsuleDir = process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
		process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;

		try {
			const sessionFile = join(dir, "interactive-abort-child.jsonl");
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
			);
			const running = makeRunning(dir, sessionFile);
			running.mode = "interactive";

			const metadata = running.launchMetadata;
			assert.ok(metadata, "the interactive wrap-up runs with persisted launch metadata");
			running.launchMetadata = { ...metadata, mode: "interactive" };

			const aborts = new AbortController();

			setTimeout(() => aborts.abort(), 100);

			await assert.rejects(
				restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 5000 }, aborts.signal),
				/aborted/i,
			);

			const log = readFileSync(tmuxLog, "utf8");
			assert.match(log, /new-window/, "the wrap-up pane is created before the shell-ready wait");
			assert.match(log, /kill-pane -t %42/, "an aborted wrap-up launch must close its pane");
			assert.equal(running.surface, undefined, "the aborted launch must not leave the surface live");
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;

			if (originalCapsuleDir === undefined) delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
			else process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = originalCapsuleDir;
		}
	});

	void it("closes a created wrap-up pane when an abort lands during its creation", async () => {
		const dir = createTestDir();
		const capsuleRoot = join(dir, "capsules");
		mkdirSync(capsuleRoot, { recursive: true });
		const binDir = dir;
		const tmuxLog = join(dir, "tmux.log");
		writeFileSync(tmuxLog, "");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\n' "$*" >> "${tmuxLog}"
case "$1" in
  new-window) sleep 0.2; printf '%%42\n' ;;
  send-keys) exit 0 ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalShell = process.env.SHELL;
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.SHELL = "/bin/sh";
		const originalCapsuleDir = process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
		process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;

		try {
			const sessionFile = join(dir, "interactive-creation-abort.jsonl");
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
			);
			const running = makeRunning(dir, sessionFile);
			running.mode = "interactive";

			const metadata = running.launchMetadata;
			assert.ok(metadata, "the interactive wrap-up runs with persisted launch metadata");
			running.launchMetadata = { ...metadata, mode: "interactive" };

			const aborts = new AbortController();

			// The abort lands during the shell-ready wait, after the pane exists:
			// the caller owns the created surface and must close it in the catch.
			setTimeout(() => aborts.abort(), 100);

			await assert.rejects(
				restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 300 }, aborts.signal),
				/aborted/i,
			);

			const log = readFileSync(tmuxLog, "utf8");
			assert.match(log, /new-window/, "the pane was created before the abort landed");
			assert.match(log, /kill-pane -t %42/, "the pane created before the abort must still be closed");
			assert.equal(running.surface, undefined, "the aborted launch must not leave the surface live");
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;

			if (originalCapsuleDir === undefined) delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
			else process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = originalCapsuleDir;
		}
	});

	void it("applies persisted deny-env to interactive wrap-up children", async () => {
		const dir = createTestDir();
		const capsuleRoot = join(dir, "capsules");
		mkdirSync(capsuleRoot, { recursive: true });
		const tmuxLog = join(dir, "tmux.log");
		writeFileSync(tmuxLog, "");
		writeExecutable(
			dir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${tmuxLog}"
case "$1" in
  new-window) printf '%%42\\n' ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalShell = process.env.SHELL;
		const originalKeep = process.env.WRAP_TEST_KEEP;
		const originalDenied = process.env.WRAP_TEST_DENIED;
		process.env.PATH = `${dir}:${originalPath ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.SHELL = "/bin/sh";
		const originalCapsuleDir = process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
		process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;
		process.env.WRAP_TEST_KEEP = "kept";
		process.env.WRAP_TEST_DENIED = "secret";

		try {
			const sessionFile = join(dir, "interactive-child.jsonl");
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
			);
			const running = makeRunning(dir, sessionFile);
			running.mode = "interactive";

			const metadata = running.launchMetadata;
			assert.ok(metadata, "the interactive wrap-up runs with persisted launch metadata");
			running.launchMetadata = { ...metadata, mode: "interactive", denyEnv: "WRAP_TEST_DENIED" };

			await restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 });

			const log = readFileSync(tmuxLog, "utf8");
			const capsuleMatch = log.match(/run-child\.mjs' '([^']+)'/);
			assert.ok(capsuleMatch, "expected the wrap-up command to invoke the capsule launcher");
			const capsule = JSON.parse(readFileSync(capsuleMatch[1], "utf8"));
			assert.equal(
				capsule.parentEnv.WRAP_TEST_DENIED,
				undefined,
				"persisted deny-env must filter the wrap-up child env",
			);
			assert.equal(capsule.parentEnv.WRAP_TEST_KEEP, "kept", "non-denied env must still flow");
			assert.equal(capsule.overrides.PI_SUBAGENT_AUTO_EXIT, "1", "wrap-up overrides must survive");
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;

			if (originalKeep === undefined) delete process.env.WRAP_TEST_KEEP;
			else process.env.WRAP_TEST_KEEP = originalKeep;

			if (originalDenied === undefined) delete process.env.WRAP_TEST_DENIED;
			else process.env.WRAP_TEST_DENIED = originalDenied;

			if (originalCapsuleDir === undefined) delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
			else process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = originalCapsuleDir;
			rmSync(capsuleRoot, { recursive: true, force: true });
		}
	});

	void it("AC12: replays the persisted extension list with its implied built-ins and never re-derives it", async () => {
		const dir = createTestDir();
		const argvFile = join(dir, "argv.txt");
		const envFile = join(dir, "env.txt");

		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"capture-pi.cjs",
			`#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(argvFile)}, process.argv.slice(2).join("\\n") + "\\n");
writeFileSync(${JSON.stringify(envFile)}, process.env.PI_SUBAGENT_EXTENSIONS ?? "");
process.stdin.resume();
`,
		);

		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: dir })}\n`);
		// The agent file now says `tools: read` and `extensions: none`, but the child launched with the expanded list.
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", "scout.md"),
			"---\nname: scout\ntools: read\nextensions: none\n---\nScout.",
		);
		const persisted = ["/ext/x.ts", "builtin:codemode", "builtin:mcp"];

		const running = {
			...makeRunning(dir, sessionFile),
			launchMetadata: { ...makeMetadata(dir), tools: "read,codemode,mcp__*", extensions: persisted },
		};

		await restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 });
		assert.ok(running.childProcess);
		running.childProcess.ref();
		await once(running.childProcess, "exit");

		const argv = (await readNonEmptyFileEventually(argvFile)).trim().split("\n");
		const extensionFlag = argv.indexOf("--no-extensions");

		assert.notEqual(extensionFlag, -1);
		assert.deepEqual(argv.slice(extensionFlag + 3, extensionFlag + 9), [
			"-e",
			"/ext/x.ts",
			"-e",
			"builtin:codemode",
			"-e",
			"builtin:mcp",
		]);

		assert.equal(await readNonEmptyFileEventually(envFile), persisted.join(","));
		assert.equal(argv.includes("--no-mcp"), false);
	});

	void it("AC12: a launch recorded before this change gets no built-in extensions on wrap-up", async () => {
		const dir = createTestDir();
		const argvFile = join(dir, "argv.txt");

		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"capture-pi.cjs",
			`#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(argvFile)}, process.argv.slice(2).join("\\n") + "\\n");
process.stdin.resume();
`,
		);

		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: dir })}\n`);
		const legacyExtensions = ["/ext/x.ts"];

		const running = {
			...makeRunning(dir, sessionFile),
			launchMetadata: { ...makeMetadata(dir), tools: "read,codemode", extensions: legacyExtensions },
		};

		await restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 });
		assert.ok(running.childProcess);
		running.childProcess.ref();
		await once(running.childProcess, "exit");

		const argv = (await readNonEmptyFileEventually(argvFile)).trim().split("\n");

		assert.equal(
			argv.some((arg) => arg.startsWith("builtin:")),
			false,
		);
		assert.ok(argv.includes("/ext/x.ts"));
	});
});
