import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/resume/resume-service.ts";
import { readSubagentLaunchMetadataEntries } from "../../src/session/launch-metadata-reader.ts";
import { writeSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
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
	useOnlyFakeHerdrCore,
	sentHerdrCoreCommand,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { writeLaunchMetadataEntry } from "../support/child-session-records.ts";

isolateAmbientSpawnGrant();

async function readNonEmptyFileEventually(path: string) {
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

function findEnvEntry(envText: string, name: string) {
	return envText.split("\n").find((row) => row.startsWith(`${name}=`));
}

function createResumeRuntime(overrides: Partial<ResumeServiceRuntime> = {}) {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	const resumeServiceRuntime: ResumeServiceRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		...overrides,
	};

	return resumeServiceRuntime;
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
			await writeLaunchMetadataEntry(sessionFile, {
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
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile,
					task: "Background deny-env probe.",
					model: "provider/override:high",
				},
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
			await writeLaunchMetadataEntry(sessionFile, {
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile },
				createResumeRuntime(),
			);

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
		const logFile = useOnlyFakeHerdrCore(binDir);
		const originalKeep = process.env.RESUME_TEST_KEEP;
		const originalCapsuleDir = process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
		process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;
		process.env.RESUME_TEST_KEEP = "kept";
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;

		try {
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
			await writeLaunchMetadataEntry(sessionFile, {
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
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile,
					task: "Interactive deny-env probe.",
				},
				createResumeRuntime(),
			);

			assert.equal(running.autoExit, true, "interactive resumes default auto-exit to true when metadata omits it");
			assert.equal(
				running.launchMetadata?.autoExit,
				undefined,
				"interactive resumes must not persist a synthesized auto-exit override",
			);
			const capsuleMatch = sentHerdrCoreCommand(logFile).match(/run-child\.mjs' '([^']+)'/);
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
			if (originalKeep === undefined) delete process.env.RESUME_TEST_KEEP;
			else process.env.RESUME_TEST_KEEP = originalKeep;

			if (originalCapsuleDir === undefined) delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
			else process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = originalCapsuleDir;

			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			rmSync(capsuleRoot, { recursive: true, force: true });
		}
	});

	void it("deletes the capsule when interactive resume delivery fails", async () => {
		const dir = createTestDir();
		const capsuleRoot = join(dir, "capsules");
		mkdirSync(capsuleRoot, { recursive: true });
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		useOnlyFakeHerdrCore(binDir);
		process.env.FAKE_HC_SEND_EXIT = "9";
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
			await writeLaunchMetadataEntry(sessionFile, {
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
				resumeSubagentSession(
					{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "Failure probe." },
					createResumeRuntime(),
				),
				/herdr-core send t7 failed/,
			);

			assert.equal(
				existsSync(capsuleRoot) ? readdirSync(capsuleRoot).length : 0,
				0,
				"an unconsumed capsule must not survive a failed interactive resume delivery",
			);
		} finally {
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
			await writeLaunchMetadataEntry(sessionFile, {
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

			await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "Deny re-arm probe." },
				createResumeRuntime(),
			);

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
			["PI_SUBAGENT_TIMEOUT", process.env.PI_SUBAGENT_TIMEOUT],
		];

		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		process.env.PI_CODING_AGENT_DIR = dir;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "999";
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "888";
		process.env.PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD = "777";
		process.env.PI_SUBAGENT_AGENT = "stale-parent-agent";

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
			await writeLaunchMetadataEntry(sessionFile, {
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

			await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "env restore probe" },
				createResumeRuntime(),
			);

			const env = await readNonEmptyFileEventually(envLog);

			const line = (name: string) => env.split("\n").find((entry) => entry.startsWith(`${name}=`));

			assert.ok(line("RESUME_HARD_KILLVIR")?.includes("from-metadata"), "configured env restored");
			assert.ok(line("PI_CODING_AGENT_DIR")?.includes("child-cfg"), "persisted agentConfigDir wins");
			assert.equal(line("PI_SUBAGENT_EXTENSIONS"), "PI_SUBAGENT_EXTENSIONS=ext-a,ext-b");
			assert.equal(line("PI_SUBAGENT_CONTEXT_WARN_THRESHOLD"), "PI_SUBAGENT_CONTEXT_WARN_THRESHOLD=80");
			assert.equal(line("PI_SUBAGENT_CONTEXT_WARN_STEP"), "PI_SUBAGENT_CONTEXT_WARN_STEP=10");
			assert.ok(
				line("PI_SUBAGENT_APPEND_SYSTEM_PROMPT")?.includes("RESUME_HARD_PROMPTVIR"),
				"append-system inheritance restored",
			);
			assert.equal(line("PI_SUBAGENT_AGENT"), "PI_SUBAGENT_AGENT=scout");
			assert.equal(line("PI_SUBAGENT_TIMEOUT"), "PI_SUBAGENT_TIMEOUT=30");
			assert.match(env, /^PI_SUBAGENT_TIMEOUT_STARTED_AT=/m);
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
			["PI_DENY_TOOLS", process.env.PI_DENY_TOOLS],
		];

		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "999";
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "888";
		process.env.PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD = "777";
		process.env.PI_SUBAGENT_TIMEOUT = "999";
		process.env.PI_SUBAGENT_IDLE_TIMEOUT = "888";
		process.env.PI_SUBAGENT_AGENT = "stale-parent-agent";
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
			await writeLaunchMetadataEntry(sessionFile, {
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

			await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "budget reset probe" },
				createResumeRuntime(),
			);

			const env = await readNonEmptyFileEventually(envLog);

			const line = (name: string) => env.split("\n").find((entry) => entry.startsWith(`${name}=`));

			assert.equal(line("PI_SUBAGENT_TIMEOUT"), "PI_SUBAGENT_TIMEOUT=");
			assert.equal(line("PI_SUBAGENT_IDLE_TIMEOUT"), "PI_SUBAGENT_IDLE_TIMEOUT=");
			assert.equal(line("PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD"), "PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD=");
			assert.equal(line("PI_SUBAGENT_CONTEXT_WARN_THRESHOLD"), "PI_SUBAGENT_CONTEXT_WARN_THRESHOLD=");
			assert.equal(line("PI_SUBAGENT_CONTEXT_WARN_STEP"), "PI_SUBAGENT_CONTEXT_WARN_STEP=");
			assert.equal(line("PI_SUBAGENT_AGENT"), "PI_SUBAGENT_AGENT=");
			assert.ok(!line("PI_SUBAGENT_TIMEOUT_STARTED_AT"), "no STARTED_AT without a budget");
			const deniedTools = (line("PI_DENY_TOOLS") ?? "").replace(/^PI_DENY_TOOLS=/, "").split(",");
			assert.ok(deniedTools.includes("subagent"), deniedTools.join(","));
			assert.ok(!deniedTools.includes("legacytool"), "the resuming session's own denials stay out");
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	void it("writes the persisted deny list exactly for a granted caller, and an empty deny as an empty value so the caller's own list cannot leak", async () => {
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
		process.env.PI_DENY_TOOLS = "subagent_status";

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
			await writeLaunchMetadataEntry(sessionFile, {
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
			const granted = await writeSession("granted-single-deny", ["read"]);
			await resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: granted,
					task: "granted deny probe",
				},
				createResumeRuntime(),
			);
			const env = await readNonEmptyFileEventually(`${join(dir, "granted-single-deny.jsonl")}.env`);

			assert.equal(findEnvEntry(env, "PI_DENY_TOOLS"), "PI_DENY_TOOLS=read");
			assert.ok(findEnvEntry(env, "PI_SUBAGENT_SPAWN_BUDGET")?.endsWith("=1"), "narrowed budget written");

			const empty = await writeSession("granted-empty-deny", []);
			await resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: empty,
					task: "empty deny probe",
				},
				createResumeRuntime(),
			);
			const emptyEnv = await readNonEmptyFileEventually(`${join(dir, "granted-empty-deny.jsonl")}.env`);

			assert.equal(findEnvEntry(emptyEnv, "PI_DENY_TOOLS"), "PI_DENY_TOOLS=");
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
			await writeLaunchMetadataEntry(sessionFile, {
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

			await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "sidecar budget probe" },
				createResumeRuntime(),
			);

			const env = await readNonEmptyFileEventually(envLog);
			const line = (entry: string) => env.split("\n").find((row) => row.startsWith(`${entry}=`));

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
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: fallbackSession,
					mode: "background",
					task: "Fallback deny probe.",
				},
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

function killProbeGroup(pid: number | undefined) {
	if (pid === undefined) return;

	try {
		process.kill(-pid, "SIGKILL");
	} catch (error) {
		if (Object(error).code !== "ESRCH") throw error;
	}
}

void describe("test-child recursion guard", () => {
	void it("exits immediately when spawned as a pi-style child of a test run", async (t) => {
		if (process.env.PI_SUBAGENT_TEST_RECURSION_PROBE === "1") return;

		const suiteFile = fileURLToPath(import.meta.url);

		const child = spawn(process.execPath, [suiteFile, "-p", "--session", "/nonexistent"], {
			env: {
				...process.env,
				PI_SUBAGENT_SESSION: "/nonexistent",
				PI_SUBAGENT_TEST_RECURSION_PROBE: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});

		t.after(() => killProbeGroup(child.pid));
		t.signal.addEventListener("abort", () => killProbeGroup(child.pid), { once: true });
		let output = "";

		// WARNING: a probe that got past the guard runs this suite, whose resume tests recurse into it; its first output ends its whole process group.
		const onOutput = (chunk: Buffer) => {
			output += chunk.toString();
			killProbeGroup(child.pid);
		};

		child.stdout?.on("data", onOutput);
		child.stderr?.on("data", onOutput);

		const exitCode = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", resolve);
		});

		assert.equal(exitCode, 0, "the recursion guard must end a spawned pi-style test child cleanly");
		assert.equal(output, "", "the guard must fire before the probe child produces test-run output");
	});
});
