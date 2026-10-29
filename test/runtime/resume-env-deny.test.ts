import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { readSubagentLaunchMetadataEntries } from "../../src/session/launch-metadata-reader.ts";
import { writeSubagentTimeoutSidecar } from "../../src/session/timeout-sidecar.ts";
import {
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	readFileSync,
	writeExecutable,
	writeFileSync,
	writeSubagentLaunchMetadataEntryForTest,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

/** The fixtures write their env dump to a temporary name and rename it, so a non-empty file is a complete one. */
async function readNonEmptyFileEventually(path: string): Promise<string> {
	let lastText = "";

	for (let attempt = 0; attempt < 50; attempt++) {
		if (existsSync(path)) {
			lastText = readFileSync(path, "utf8");

			if (lastText.trim().length > 0) return lastText;
		}

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous delay so the 0.5s budget bounds the wait.
		await new Promise((resolve) => setTimeout(resolve, 10));
	}

	throw new Error(`Timed out waiting for ${path}; last content: ${lastText}`);
}

/** Find the `NAME=value` line a captured child env dump carries for one variable. */
function findEnvEntry(envText: string, name: string): string | undefined {
	return envText.split("\n").find((row) => row.startsWith(`${name}=`));
}

/** A neutral resume runtime; pass overrides for the model registry the test focuses on. */
function createResumeRuntime(overrides: Partial<ResumeServiceRuntime> = {}): ResumeServiceRuntime {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	return {
		isMuxAvailable: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		...overrides,
	};
}

void describe("subagent_resume env filtering", () => {
	void it("applies persisted deny-env and persists model overrides on background resumes", async () => {
		const dir = createTestDir();
		const stdinLog = join(dir, "stdin.log");
		const envLog = join(dir, "env.log");

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
cat > '${stdinLog}'
printenv | sort > '${envLog}.tmp' && mv '${envLog}.tmp' '${envLog}'
`,
		);

		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		const originalDeny = process.env.PI_SUBAGENT_ENV_DENY;
		process.env.PI_SUBAGENT_ENV_DENY = "RESUME_TEST_GLOBAL_DENY";
		const originalAgentDeny = process.env.RESUME_TEST_AGENT_DENY;
		process.env.RESUME_TEST_AGENT_DENY = "agent-denied";
		const originalKeep = process.env.RESUME_TEST_KEEP;
		process.env.RESUME_TEST_KEEP = "kept";

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				model: "provider/original",
				modelRef: "provider/original:low",
				allowModelOverride: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
				denyEnv: "RESUME_TEST_AGENT_DENY, RESUME_TEST_MISSING_*",
			});

			await resumeSubagentSession(
				{ sessionFile, task: "Background deny-env probe.", model: "provider/override:high" },
				createResumeRuntime({
					modelRegistry: {
						getAvailable: () => [{ provider: "provider", id: "override", thinkingLevelMap: { high: "high" } }],
					},
				}),
			);

			await readNonEmptyFileEventually(envLog);
			const env = readFileSync(envLog, "utf8");
			assert.doesNotMatch(env, /RESUME_TEST_AGENT_DENY=/, "persisted agent deny-env must filter the child env");
			assert.doesNotMatch(env, /RESUME_TEST_GLOBAL_DENY=/, "global deny must filter the child env");
			assert.match(env, /RESUME_TEST_KEEP=kept/, "non-denied env must still flow");
			assert.match(env, /PI_SUBAGENT_NAME=resume-child/, "controlled overrides must still flow");
			const entries = readSubagentLaunchMetadataEntries(sessionFile);
			assert.equal(entries.length, 2, "a resume model override must append launch metadata");
			assert.equal(entries.at(-1)?.modelRef, "provider/override:high");
			assert.equal(entries.at(-1)?.modelSource, "resume-override");
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;

			if (originalDeny === undefined) delete process.env.PI_SUBAGENT_ENV_DENY;
			else process.env.PI_SUBAGENT_ENV_DENY = originalDeny;

			if (originalAgentDeny === undefined) delete process.env.RESUME_TEST_AGENT_DENY;
			else process.env.RESUME_TEST_AGENT_DENY = originalAgentDeny;

			if (originalKeep === undefined) delete process.env.RESUME_TEST_KEEP;
			else process.env.RESUME_TEST_KEEP = originalKeep;
		}
	});

	void it("forces auto-exit when persisted background metadata says false", async () => {
		const dir = createTestDir();
		const capturedAutoExit = join(dir, "captured-auto-exit.txt");

		const bin = writeExecutable(
			dir,
			"capture-auto-exit",
			"#!/usr/bin/env bash\nprintf '%s' \"$PI_SUBAGENT_AUTO_EXIT\" > " + JSON.stringify(capturedAutoExit) + "\n",
		);

		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "legacy-background.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "legacy-background",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "legacy-background",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: false,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			const running = await resumeSubagentSession({ sessionFile }, createResumeRuntime());

			assert.equal(running.mode, "background");
			assert.equal(running.async, true);
			assert.equal(running.autoExit, true);
			assert.equal(running.launchMetadata?.autoExit, true);
			assert.equal(await readNonEmptyFileEventually(capturedAutoExit), "1");
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("applies persisted deny-env to interactive resumes", async () => {
		const dir = createTestDir();
		const capsuleRoot = join(dir, "capsules");
		mkdirSync(capsuleRoot, { recursive: true });
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const logFile = join(dir, "tmux.log");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_TMUX_LOG"
case "$1" in
  new-window) printf '%%42\\n' ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalKeep = process.env.RESUME_TEST_KEEP;
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.FAKE_TMUX_LOG = logFile;
		const originalCapsuleDir = process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
		process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;
		process.env.RESUME_TEST_KEEP = "kept";
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;

		try {
			// A forced-background dispatch (as under the m083 OOM mutant) must
			// spawn the inert fake, never the argv[1] test-file fallback.
			process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");

			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "interactive",
				sessionMode: "fork",
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
				denyEnv: "RESUME_TEST_AGENT_DENY, RESUME_TEST_MISSING_*",
			});

			const running = await resumeSubagentSession(
				{ sessionFile, task: "Interactive deny-env probe." },
				createResumeRuntime(),
			);

			assert.equal(running.autoExit, true, "interactive resumes default auto-exit to true when metadata omits it");
			assert.equal(
				running.launchMetadata?.autoExit,
				undefined,
				"interactive resumes must not persist a synthesized auto-exit override",
			);
			const log = readFileSync(logFile, "utf8");
			const capsuleMatch = log.match(/run-child\.mjs' '([^']+)'/);
			assert.ok(capsuleMatch, "expected the resume command to invoke the capsule launcher");
			const capsule = JSON.parse(readFileSync(capsuleMatch[1], "utf8"));
			assert.equal(
				capsule.parentEnv.RESUME_TEST_AGENT_DENY,
				undefined,
				"persisted deny-env must filter the resumed child env",
			);
			assert.equal(capsule.parentEnv.RESUME_TEST_KEEP, "kept", "non-denied env must still flow");
			assert.equal(capsule.overrides.PI_SUBAGENT_NAME, "resume-child", "controlled overrides must survive");
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalKeep === undefined) delete process.env.RESUME_TEST_KEEP;
			else process.env.RESUME_TEST_KEEP = originalKeep;

			if (originalCapsuleDir === undefined) delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
			else process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = originalCapsuleDir;

			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			delete process.env.FAKE_TMUX_LOG;
			rmSync(capsuleRoot, { recursive: true, force: true });
		}
	});

	void it("deletes the capsule when interactive resume delivery fails", async () => {
		const dir = createTestDir();
		const capsuleRoot = join(dir, "capsules");
		mkdirSync(capsuleRoot, { recursive: true });
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
case "$1" in
  new-window) printf '%%42\\n' ;;
  send-keys) exit 9 ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		const originalCapsuleDir = process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
		process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "interactive",
				sessionMode: "fork",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			await assert.rejects(
				resumeSubagentSession({ sessionFile, task: "Failure probe." }, createResumeRuntime()),
				/send-keys|Command failed|tmux/i,
			);

			assert.equal(
				existsSync(capsuleRoot) ? readdirSync(capsuleRoot).length : 0,
				0,
				"an unconsumed capsule must not survive a failed interactive resume delivery",
			);
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalCapsuleDir === undefined) delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
			else process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = originalCapsuleDir;
		}
	});

	void it("re-arms persisted denyTools over a differing parent PI_DENY_TOOLS", async () => {
		const dir = createTestDir();
		const envLog = join(dir, "env.log");

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
printenv | sort > '${envLog}.tmp' && mv '${envLog}.tmp' '${envLog}'
`,
		);

		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		const originalDenyTools = process.env.PI_DENY_TOOLS;
		process.env.PI_DENY_TOOLS = "write,edit";

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "deny-rearm-child",
				agent: "scout",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: ["read"],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				boundarySystemPrompt: false,
				cwd: dir,
			});

			await resumeSubagentSession({ sessionFile, task: "Deny re-arm probe." }, createResumeRuntime());

			await readNonEmptyFileEventually(envLog);

			const denyLine = readFileSync(envLog, "utf8")
				.split("\n")
				.find((line) => line.startsWith("PI_DENY_TOOLS="));

			assert.match(denyLine ?? "", /^PI_DENY_TOOLS=read(,|$)/, "persisted denyTools must be re-armed for the child");
			assert.doesNotMatch(denyLine ?? "", /write|edit/, "the parent's differing deny list must not be laundered in");
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;

			if (originalDenyTools === undefined) delete process.env.PI_DENY_TOOLS;
			else process.env.PI_DENY_TOOLS = originalDenyTools;
		}
	});

	void it("restores persisted per-invocation env, identity, and budgets for the resumed child", async () => {
		const dir = createTestDir();
		const stdinLog = join(dir, "stdin.log");
		const envLog = join(dir, "env.log");
		const childConfigDir = join(dir, "child-cfg");
		mkdirSync(childConfigDir, { recursive: true });

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
cat > '${stdinLog}'
printenv | sort > '${envLog}.tmp' && mv '${envLog}.tmp' '${envLog}'
`,
		);

		const saved: Array<[string, string | undefined]> = [
			["PI_SUBAGENT_PI_COMMAND", process.env.PI_SUBAGENT_PI_COMMAND],
			["PI_CODING_AGENT_DIR", process.env.PI_CODING_AGENT_DIR],
			["PI_SUBAGENT_CONTEXT_WARN_THRESHOLD", process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD],
			["PI_SUBAGENT_CONTEXT_WARN_STEP", process.env.PI_SUBAGENT_CONTEXT_WARN_STEP],
			["PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD", process.env.PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD],
			["PI_SUBAGENT_AGENT", process.env.PI_SUBAGENT_AGENT],
			["PI_SUBAGENT_ENABLE_SET_TAB_TITLE", process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE],
			["PI_SUBAGENT_TIMEOUT", process.env.PI_SUBAGENT_TIMEOUT],
		];

		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		process.env.PI_CODING_AGENT_DIR = dir;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "999";
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "888";
		process.env.PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD = "777";
		process.env.PI_SUBAGENT_AGENT = "stale-parent-agent";
		process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = "1";

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: childConfigDir,
				cwd: dir,
				boundarySystemPrompt: false,
				env: "RESUME_HARD_KILLVIR=from-metadata",
				extensions: ["ext-a", "ext-b"],
				contextWarnThreshold: "80",
				contextWarnStep: "10",
				timeout: 30,
				inheritAppendSystem: true,
				systemPromptMode: "append",
				systemPrompt: "RESUME_HARD_PROMPTVIR",
			});

			await resumeSubagentSession({ sessionFile, task: "env restore probe" }, createResumeRuntime());

			const env = await readNonEmptyFileEventually(envLog);

			const line = (name: string) => env.split("\n").find((entry) => entry.startsWith(`${name}=`));

			// Persisted user-configured env survives the resume boundary.
			assert.ok(line("RESUME_HARD_KILLVIR")?.includes("from-metadata"), "configured env restored");
			// Persisted agentConfigDir wins over the parent's value.
			assert.ok(line("PI_CODING_AGENT_DIR")?.includes("child-cfg"), "persisted agentConfigDir wins");
			// Saved extensions are re-armed for the child.
			assert.equal(line("PI_SUBAGENT_EXTENSIONS"), "PI_SUBAGENT_EXTENSIONS=ext-a,ext-b");
			// Persisted context-warn values override stale parent values.
			assert.equal(line("PI_SUBAGENT_CONTEXT_WARN_THRESHOLD"), "PI_SUBAGENT_CONTEXT_WARN_THRESHOLD=80");
			assert.equal(line("PI_SUBAGENT_CONTEXT_WARN_STEP"), "PI_SUBAGENT_CONTEXT_WARN_STEP=10");
			// The append-system inheritance plan carries the persisted prompt in env.
			assert.ok(
				line("PI_SUBAGENT_APPEND_SYSTEM_PROMPT")?.includes("RESUME_HARD_PROMPTVIR"),
				"append-system inheritance restored",
			);
			// Identity: the persisted agent reaches the child, not the parent's stale one.
			assert.equal(line("PI_SUBAGENT_AGENT"), "PI_SUBAGENT_AGENT=scout");
			// A budget-only timeout arms the started-at stamp even without an idle budget.
			assert.equal(line("PI_SUBAGENT_TIMEOUT"), "PI_SUBAGENT_TIMEOUT=30");
			assert.match(env, /^PI_SUBAGENT_TIMEOUT_STARTED_AT=/m);
			// The tab-title toggle travels with the context vars when the parent opted in.
			assert.equal(line("PI_SUBAGENT_ENABLE_SET_TAB_TITLE"), "PI_SUBAGENT_ENABLE_SET_TAB_TITLE=1");
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	void it("resets stale parent budget env and arms spawning deny tools when metadata carries none", async () => {
		const dir = createTestDir();
		const stdinLog = join(dir, "stdin.log");
		const envLog = join(dir, "env.log");

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
cat > '${stdinLog}'
printenv | sort > '${envLog}.tmp' && mv '${envLog}.tmp' '${envLog}'
`,
		);

		const saved: Array<[string, string | undefined]> = [
			["PI_SUBAGENT_PI_COMMAND", process.env.PI_SUBAGENT_PI_COMMAND],
			["PI_SUBAGENT_CONTEXT_WARN_THRESHOLD", process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD],
			["PI_SUBAGENT_CONTEXT_WARN_STEP", process.env.PI_SUBAGENT_CONTEXT_WARN_STEP],
			["PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD", process.env.PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD],
			["PI_SUBAGENT_TIMEOUT", process.env.PI_SUBAGENT_TIMEOUT],
			["PI_SUBAGENT_IDLE_TIMEOUT", process.env.PI_SUBAGENT_IDLE_TIMEOUT],
			["PI_SUBAGENT_AGENT", process.env.PI_SUBAGENT_AGENT],
			["PI_SUBAGENT_ENABLE_SET_TAB_TITLE", process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE],
			["PI_DENY_TOOLS", process.env.PI_DENY_TOOLS],
		];

		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "999";
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "888";
		process.env.PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD = "777";
		process.env.PI_SUBAGENT_TIMEOUT = "999";
		process.env.PI_SUBAGENT_IDLE_TIMEOUT = "888";
		process.env.PI_SUBAGENT_AGENT = "stale-parent-agent";
		delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
		process.env.PI_DENY_TOOLS = "legacytool";

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			await resumeSubagentSession({ sessionFile, task: "budget reset probe" }, createResumeRuntime());

			const env = await readNonEmptyFileEventually(envLog);

			const line = (name: string) => env.split("\n").find((entry) => entry.startsWith(`${name}=`));

			// Stale parent budget/warn values must not leak into the resumed child.
			assert.equal(line("PI_SUBAGENT_TIMEOUT"), "PI_SUBAGENT_TIMEOUT=");
			assert.equal(line("PI_SUBAGENT_IDLE_TIMEOUT"), "PI_SUBAGENT_IDLE_TIMEOUT=");
			assert.equal(line("PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD"), "PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD=");
			assert.equal(line("PI_SUBAGENT_CONTEXT_WARN_THRESHOLD"), "PI_SUBAGENT_CONTEXT_WARN_THRESHOLD=");
			assert.equal(line("PI_SUBAGENT_CONTEXT_WARN_STEP"), "PI_SUBAGENT_CONTEXT_WARN_STEP=");
			assert.equal(line("PI_SUBAGENT_AGENT"), "PI_SUBAGENT_AGENT=");
			// No budget: no started-at stamp.
			assert.ok(!line("PI_SUBAGENT_TIMEOUT_STARTED_AT"), "no STARTED_AT without a budget");
			// The tab-title toggle stays absent when the parent never opted in.
			assert.ok(!line("PI_SUBAGENT_ENABLE_SET_TAB_TITLE"), "no tab-title toggle without opt-in");
			// An ungranted resume re-arms the spawning deny tools on top of the fallback.
			assert.match(line("PI_DENY_TOOLS") ?? "", /(,|^)subagent(,|$)/);
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	void it("writes the persisted deny list exactly for a granted caller and leaves an empty deny unset", async () => {
		const dir = createTestDir();

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
if [ -n "\${PI_SUBAGENT_SESSION}" ]; then printenv | sort > "\${PI_SUBAGENT_SESSION}.env.tmp" && mv "\${PI_SUBAGENT_SESSION}.env.tmp" "\${PI_SUBAGENT_SESSION}.env"; fi
`,
		);

		const saved: Array<[string, string | undefined]> = [
			["PI_SUBAGENT_PI_COMMAND", process.env.PI_SUBAGENT_PI_COMMAND],
			["PI_SUBAGENT_SPAWNABLE", process.env.PI_SUBAGENT_SPAWNABLE],
			["PI_SUBAGENT_SPAWN_BUDGET", process.env.PI_SUBAGENT_SPAWN_BUDGET],
			["PI_SUBAGENT_SPAWN_DEPTH", process.env.PI_SUBAGENT_SPAWN_DEPTH],
			["PI_DENY_TOOLS", process.env.PI_DENY_TOOLS],
		];

		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		process.env.PI_SUBAGENT_SPAWNABLE = "true";
		process.env.PI_SUBAGENT_SPAWN_BUDGET = "2";
		process.env.PI_SUBAGENT_SPAWN_DEPTH = "1";
		delete process.env.PI_DENY_TOOLS;

		const writeSession = async (name: string, denyTools: string[]) => {
			const sessionFile = join(dir, `${name}.jsonl`);
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: `${name}-session`,
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name,
				agent: "scout",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools,
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
				spawnableAgents: true,
				spawnBudget: 1,
			});

			return sessionFile;
		};

		try {
			// Granted caller, single-tool persisted deny: the list is written verbatim
			// (no spawning-tool additions once the narrowed budget is positive).
			const granted = await writeSession("granted-single-deny", ["read"]);
			await resumeSubagentSession({ sessionFile: granted, task: "granted deny probe" }, createResumeRuntime());
			const env = await readNonEmptyFileEventually(`${join(dir, "granted-single-deny.jsonl")}.env`);

			assert.equal(findEnvEntry(env, "PI_DENY_TOOLS"), "PI_DENY_TOOLS=read");
			assert.ok(findEnvEntry(env, "PI_SUBAGENT_SPAWN_BUDGET")?.endsWith("=1"), "narrowed budget written");

			// Granted caller, empty persisted deny: the variable must stay absent,
			// not collapse to an empty string.
			const empty = await writeSession("granted-empty-deny", []);
			await resumeSubagentSession({ sessionFile: empty, task: "empty deny probe" }, createResumeRuntime());
			const emptyEnv = await readNonEmptyFileEventually(`${join(dir, "granted-empty-deny.jsonl")}.env`);

			assert.ok(
				!findEnvEntry(emptyEnv, "PI_DENY_TOOLS"),
				`PI_DENY_TOOLS must be absent for an empty deny, got ${JSON.stringify(findEnvEntry(emptyEnv, "PI_DENY_TOOLS"))}`,
			);
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	void it("falls back to the previous timeout verdict budget when metadata carries none", async () => {
		const dir = createTestDir();
		const envLog = join(dir, "env.log");

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
printenv | sort > '${envLog}.tmp' && mv '${envLog}.tmp' '${envLog}'
`,
		);

		const saved: Array<[string, string | undefined]> = [
			["PI_SUBAGENT_PI_COMMAND", process.env.PI_SUBAGENT_PI_COMMAND],
			["PI_SUBAGENT_TIMEOUT", process.env.PI_SUBAGENT_TIMEOUT],
			["PI_SUBAGENT_IDLE_TIMEOUT", process.env.PI_SUBAGENT_IDLE_TIMEOUT],
		];

		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		delete process.env.PI_SUBAGENT_TIMEOUT;
		delete process.env.PI_SUBAGENT_IDLE_TIMEOUT;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});
			writeSubagentTimeoutSidecar(sessionFile, {
				kind: "timeout",
				blocksResume: false,
				budget: { timeoutSeconds: 45, idleTimeoutSeconds: 50 },
			});

			await resumeSubagentSession({ sessionFile, task: "sidecar budget probe" }, createResumeRuntime());

			const env = await readNonEmptyFileEventually(envLog);
			const line = (entry: string) => env.split("\n").find((row) => row.startsWith(`${entry}=`));

			// A session that never persisted launch metadata inherits the budgets the
			// killed run was under (clearResumeSidecars reads the verdict before clearing).
			assert.equal(line("PI_SUBAGENT_TIMEOUT"), "PI_SUBAGENT_TIMEOUT=45");
			assert.equal(line("PI_SUBAGENT_IDLE_TIMEOUT"), "PI_SUBAGENT_IDLE_TIMEOUT=50");
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	void it("falls back to the parent PI_DENY_TOOLS when no launch metadata persists", async () => {
		const dir = createTestDir();
		const fallbackSession = join(dir, "fallback-resume.jsonl");
		const fallbackEnvLog = `${fallbackSession}.env`;

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
if [ -n "\${PI_SUBAGENT_SESSION}" ]; then printenv | sort > "\${PI_SUBAGENT_SESSION}.env.tmp" && mv "\${PI_SUBAGENT_SESSION}.env.tmp" "\${PI_SUBAGENT_SESSION}.env"; fi
`,
		);

		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		const originalDenyTools = process.env.PI_DENY_TOOLS;

		try {
			const writeSession = (file: string) => {
				writeFileSync(
					file,
					JSON.stringify({
						type: "session",
						version: 3,
						id: file,
						timestamp: new Date().toISOString(),
						cwd: dir,
					}) + "\n",
				);

				return file;
			};

			writeSession(fallbackSession);
			process.env.PI_DENY_TOOLS = " write , , edit ";
			await resumeSubagentSession(
				{ sessionFile: fallbackSession, mode: "background", task: "Fallback deny probe." },
				createResumeRuntime(),
			);

			const fallbackLine = await readNonEmptyFileEventually(fallbackEnvLog).then((env) =>
				env.split("\n").find((line) => line.startsWith("PI_DENY_TOOLS=")),
			);

			assert.match(
				fallbackLine ?? "",
				/^PI_DENY_TOOLS=write,edit(,|$)/,
				"without persisted metadata the parent deny list is the fallback, trimmed and deduplicated of empties",
			);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;

			if (originalDenyTools === undefined) delete process.env.PI_DENY_TOOLS;
			else process.env.PI_DENY_TOOLS = originalDenyTools;
		}
	});
});

// Regression test for the 2026-10-07 OOM incident: a resume fixture without a
// PI_SUBAGENT_PI_COMMAND override spawned this test file itself as a detached
// pi child (the getPiInvocation argv[1] fallback), and the child re-ran the
// suite, recursing. The support-side recursion guard must end such a child
// before it registers any test.
void describe("test-child recursion guard", () => {
	void it("exits immediately when spawned as a pi-style child of a test run", async () => {
		// The probe child re-runs this suite file. If the guard is ever removed,
		// the child would execute every suite test; skipping the probe inside the
		// child bounds that failure to one extra suite run instead of recursion.
		if (process.env.PI_SUBAGENT_TEST_RECURSION_PROBE === "1") return;

		const suiteFile = fileURLToPath(import.meta.url);
		const startedAt = Date.now();

		const child = spawn(process.execPath, [suiteFile, "-p", "--session", "/nonexistent"], {
			env: {
				...process.env,
				PI_SUBAGENT_SESSION: "/nonexistent",
				PI_SUBAGENT_TEST_RECURSION_PROBE: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});

		let output = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});

		const exitCode = await new Promise<number | null>((resolve, reject) => {
			// Hard bound for a hung child; the guard itself exits synchronously.
			const timeout = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error("the recursion probe child did not exit within 10s"));
			}, 10_000);

			child.on("error", (error) => {
				clearTimeout(timeout);
				reject(error);
			});
			child.on("exit", (code) => {
				clearTimeout(timeout);
				resolve(code);
			});
		});

		assert.equal(exitCode, 0, "the recursion guard must end a spawned pi-style test child cleanly");
		// The decisive discriminator: a guard-fired child produces no output at
		// all, while a guard-less child re-runs the whole suite and emits TAP.
		// (The empty-output check, not the clock, separates red from green: cold
		// module load alone measured ~2.3s here, and a suite run can also finish
		// fast on a quiet host.)
		assert.equal(output, "", "the guard must fire before the probe child produces test-run output");
		assert.ok(Date.now() - startedAt < 10_000, `the probe child must exit quickly, took ${Date.now() - startedAt}ms`);
	});
});
