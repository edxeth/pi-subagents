import { spawn, spawnSync } from "node:child_process";
import { trustProjectForTest } from "../support/project-trust.ts";
import { realpathSync, rmSync } from "node:fs";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { launchInteractiveSubagent } from "../../src/launch/interactive.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { bindTopLevelTree, leaveTopLevelTree } from "../../src/runtime/tree-identity.ts";
import {
	ASSISTANT_MSG,
	assert,
	createSessionFile,
	createTestDir,
	describe,
	existsSync,
	HERDR_CORE_APP_LABELS,
	herdrCoreCalls,
	it,
	join,
	loadAgentDefaultsForTest,
	MODEL_CHANGE,
	mkdirSync,
	readNonEmptyFileEventually,
	readFileSync,
	SESSION_HEADER,
	USER_MSG,
	writeExecutable,
	useOnlyFakeHerdrCore,
	writeFileSync,
} from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { enforceAgentFrontmatterForTest, readSubagentLaunchMetadataForTest } from "../support/project.ts";

function clearLaunchEnv() {
	delete process.env.PI_SUBAGENT_HERDR_PLACEMENT;
	delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
	delete process.env.PI_SUBAGENT_HERDR_MIN_ROWS;
	delete process.env.PI_SUBAGENT_PI_COMMAND;
	delete process.env.PI_SUBAGENT_NAME;
	delete process.env.PI_SUBAGENT_SESSION;
	delete process.env.PI_SUBAGENT_SURFACE;
}

interface FakeHerdrCore {
	dir: string;
	logFile: string;
}

function useFakeHerdrCore() {
	const dir = createTestDir();
	clearLaunchEnv();
	const logFile = useOnlyFakeHerdrCore(dir);
	process.env.FAKE_HC_LABELS = HERDR_CORE_APP_LABELS;

	return { dir, logFile } satisfies FakeHerdrCore;
}

function writeParentSession(dir: string) {
	return createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
}

function extractCapsulePath(commandText: string) {
	const match = commandText.match(/run-child\.mjs' '([^']+)'/);

	if (!match?.[1]) throw new Error("Expected the launch command to invoke the capsule launcher");

	return match[1];
}

function readLaunchCapsule(launchScript: string) {
	const capsule: {
		args: string[];
		overrides: Record<string, string>;
		parentEnv: Record<string, string>;
		cwd?: string;
	} = JSON.parse(readFileSync(extractCapsulePath(launchScript), "utf8"));

	return capsule;
}

function extractLaunchScriptPath(logFile: string) {
	const send = herdrCoreCalls(logFile).find((line) => line.startsWith("send t7 "));
	const match = send?.match(/^send t7 '([^']+)'/);

	if (!match?.[1])
		throw new Error(`Expected the launch to send a staged shell script to t7: ${herdrCoreCalls(logFile).join("\n")}`);

	return match[1];
}

function readLaunchScript(logFile: string) {
	return readFileSync(extractLaunchScriptPath(logFile), "utf8");
}

function childRun(logFile: string) {
	return herdrCoreCalls(logFile).find((line) => line.startsWith("run ")) ?? "";
}

void describe("interactive launch parity", () => {
	void it("records child exit status through a direct sentinel before the staged script exits", async () => {
		const originalPath = process.env.PATH;
		const { dir, logFile } = useFakeHerdrCore();
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		process.env.PATH = `${dir}:${originalPath ?? ""}`;
		process.env.SHELL = "/bin/sh";

		try {
			const cwd = createTestDir();
			process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
			mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi", "agents", "sentinel-child.md"),
				["---", "name: sentinel-child", "auto-exit: true", "---", "Exit immediately for sentinel verification."].join(
					"\n",
				),
			);
			const fakePi = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 42\n");
			process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
			const parentSession = writeParentSession(cwd);

			const running = await launchInteractiveSubagent(
				{
					name: "sentinel-launch-child",
					title: "Sentinel launch child",
					task: "Check staged sentinel status.",
					agent: "sentinel-child",
				},
				{
					cwd,
					isProjectTrusted: trustProjectForTest(cwd),
					sessionManager: {
						getSessionFile: () => parentSession,
						getSessionId: () => "parent-session-id",
						getLeafId: () => "asst-001",
					},
				},
				{
					getContextWindow: () => undefined,
					getShellReadyDelayMs: () => 0,
				},
			);

			const sentinelFile = running.doneSentinelFile;
			assert.ok(sentinelFile, "interactive launch must record a done sentinel file");
			const launchScriptPath = extractLaunchScriptPath(logFile);
			const launchScript = readFileSync(launchScriptPath, "utf8");
			const command = launchScript.split("\n").slice(1).join("\n").trim();

			const shell = spawn("/bin/sh", [], {
				stdio: ["pipe", "ignore", "ignore"],
			});

			try {
				shell.stdin.write(`${command}\n`);
				const sentinel = await readNonEmptyFileEventually(sentinelFile, (text) => /__SUBAGENT_DONE_42__/.test(text));
				assert.match(sentinel, /__SUBAGENT_DONE_42__/);
			} finally {
				shell.stdin.end("exit\n");
			}

			rmSync(sentinelFile, { force: true });
			assert.equal(existsSync(extractCapsulePath(launchScript)), false, "capsule must be consumed after one run");
			const result = spawnSync(launchScriptPath, { encoding: "utf8" });
			assert.equal(result.error, undefined);
			assert.match(readFileSync(sentinelFile, "utf8"), /__SUBAGENT_DONE_\d+__/);
		} finally {
			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;

			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
		}
	});

	void it("launches interactive children with resolved cwd, session, approval, and surface facts", async () => {
		const { logFile } = useFakeHerdrCore();
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		const childCwd = join(cwd, "child-workspace");
		mkdirSync(childCwd, { recursive: true });
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "path-session.md"),
			[
				"---",
				"name: path-session",
				"session-mode: fork",
				"no-session: true",
				"trust-project: true",
				"cwd: child-workspace",
				"env: |",
				"  CUSTOM_ENV=from-agent",
				"flags: --alpha 'two words'",
				"---",
				"Preserve resolved runtime facts.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);

		const running = await launchInteractiveSubagent(
			{
				name: "path-session-child",
				title: "Path session child",
				task: "Check launch parity.",
				agent: "path-session",
			},
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{
				getContextWindow: () => 4096,
				getShellReadyDelayMs: () => 0,
			},
		);

		assert.equal(running.mode, "interactive");
		assert.equal(running.surface, "t7");
		assert.equal(running.noSession, true);
		assert.equal(running.modelContextWindow, 4096);

		const metadata = readSubagentLaunchMetadataForTest(running.sessionFile);
		assert.equal(metadata?.mode, "interactive");
		assert.equal(metadata?.sessionMode, "fork");
		assert.equal(metadata?.noSession, true);
		assert.equal(metadata?.trustProject, true);
		assert.equal(metadata?.cwd, childCwd);
		assert.equal(metadata?.env, "CUSTOM_ENV=from-agent");
		assert.equal(metadata?.flags, "--alpha 'two words'");

		assert.match(
			childRun(logFile),
			/^run --bg --json --no-notify --parent t1 --name pi-path-session-path-ses[a-z0-9-]*-[0-9a-f]{6} /,
		);
		const launchScript = readLaunchScript(logFile);
		assert.match(launchScript, new RegExp(`cd '${childCwd.replace(/'/g, "'\\''")}' &&`));
		const capsule = readLaunchCapsule(launchScript);
		assert.equal(capsule.cwd, childCwd);
		const sessionIndex = capsule.args.indexOf("--session");
		assert.notEqual(sessionIndex, -1);
		assert.equal(capsule.args[sessionIndex + 1], running.sessionFile);
		assert.ok(capsule.args.includes("--no-session"));
		assert.ok(capsule.args.includes("--approve"));
		assert.equal(capsule.overrides.CUSTOM_ENV, "from-agent");
		assert.equal(capsule.overrides.PI_SUBAGENT_SURFACE, "t7");
		const alphaIndex = capsule.args.indexOf("--alpha");
		assert.notEqual(alphaIndex, -1);
		assert.equal(capsule.args[alphaIndex + 1], "two words");
		assert.doesNotMatch(launchScript, /CUSTOM_ENV=/);
		assert.doesNotMatch(launchScript, /PI_SUBAGENT_SURFACE=/);
	});

	void it("AC2/AC6: launches an interactive child with the implied built-ins before flags: --tools", async () => {
		const { logFile } = useFakeHerdrCore();
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "mcp-probe.md"),
			[
				"---",
				"name: mcp-probe",
				"extensions: x.ts",
				"tools: read,codemode,mcp__*",
				"flags: --tools read,codemode",
				"---",
				"Probe the built-in tools.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);

		const running = await launchInteractiveSubagent(
			{ name: "mcp-probe-child", title: "MCP probe child", task: "Probe.", agent: "mcp-probe" },
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{ getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 },
		);

		const { args } = readLaunchCapsule(readLaunchScript(logFile));
		const extensionFlag = args.indexOf("--no-extensions");

		assert.notEqual(extensionFlag, -1);

		assert.deepEqual(args.slice(extensionFlag + 3, extensionFlag + 9), [
			"-e",
			join(cwd, "x.ts"),
			"-e",
			"builtin:codemode",
			"-e",
			"builtin:mcp",
		]);

		const toolFlags = args.flatMap((arg, index) => (arg === "--tools" ? [args[index + 1]] : []));

		assert.equal(toolFlags.length, 2);
		assert.match(toolFlags[0], /^read,codemode,mcp__\*,subagent_done/);
		assert.equal(toolFlags[0].split(",").includes("subagent_message"), true);
		assert.equal(toolFlags[1], "read,codemode");
		assert.equal(args.includes("--no-mcp"), false);

		assert.deepEqual(readSubagentLaunchMetadataForTest(running.sessionFile)?.extensions, [
			join(cwd, "x.ts"),
			"builtin:codemode",
			"builtin:mcp",
		]);
	});

	void it("uses an agent env placement policy before creating the child surface", async () => {
		const { logFile } = useFakeHerdrCore();
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "auto";
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "tab-child.md"),
			[
				"---",
				"name: tab-child",
				"auto-exit: true",
				"env: PI_SUBAGENT_HERDR_PLACEMENT=tab",
				"---",
				"Use a dedicated tab.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);

		const running = await launchInteractiveSubagent(
			{
				name: "tab-placement-child",
				title: "Tab placement child",
				task: "Check per-agent placement.",
				agent: "tab-child",
			},
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{
				getContextWindow: () => undefined,
				getShellReadyDelayMs: () => 0,
			},
		);

		assert.equal(running.surface, "t7");
		assert.equal(readSubagentLaunchMetadataForTest(running.sessionFile)?.herdrPlacementPolicy, "tab");
		assert.match(childRun(logFile), / --label herdr\.space=spa1 --label herdr\.tab=pi-subagents-[0-9a-f]{12}$/);
	});

	void it("places a grouped child in a shared tab owned by the launching parent session", async () => {
		const { logFile } = useFakeHerdrCore();
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "grouped-child.md"),
			[
				"---",
				"name: grouped-child",
				"auto-exit: true",
				"env: PI_SUBAGENT_HERDR_PLACEMENT=grouped",
				"---",
				"Group.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);

		const running = await launchInteractiveSubagent(
			{ name: "grouped-child", title: "Grouped child", task: "Check grouped placement.", agent: "grouped-child" },
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "grouped-parent-id",
					getSessionName: () => "Release prep",
					getLeafId: () => "asst-001",
				},
			},
			{ getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 },
		);

		assert.match(childRun(logFile), / --label herdr\.space=spa1 --label herdr\.tab=pi-subagents-[0-9a-f]{12}$/);
		assert.deepEqual(running.surfaceOwner, { sessionId: "grouped-parent-id", title: "Release prep" });
		assert.equal(running.herdrPlacementPolicy, "grouped");
	});

	void it("launches a blocking auto-exit interactive child with its lifecycle facts", async () => {
		const { logFile } = useFakeHerdrCore();
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "blocking-child.md"),
			[
				"---",
				"name: blocking-child",
				"mode: interactive",
				"auto-exit: true",
				"async: false",
				"spawning: false",
				"---",
				"Launch a blocking child.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);

		const baseParams = {
			name: "blocking-child-child",
			title: "Blocking child",
			task: "Check blocking launch parity.",
			agent: "blocking-child",
		};

		const agentDefs = loadAgentDefaultsForTest("blocking-child", undefined, cwd, cwd);
		const effectiveParams = enforceAgentFrontmatterForTest(baseParams, agentDefs);
		assert.equal(effectiveParams.async, false);
		assert.equal(effectiveParams.blocking, true);

		const running = await launchInteractiveSubagent(
			effectiveParams,
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{
				getContextWindow: () => 4096,
				getShellReadyDelayMs: () => 0,
			},
		);

		assert.equal(running.mode, "interactive");
		assert.equal(running.surface, "t7");
		assert.equal(running.async, false);
		assert.equal(running.blocking, true);
		assert.equal(running.autoExit, true);

		const metadata = readSubagentLaunchMetadataForTest(running.sessionFile);
		assert.equal(metadata?.mode, "interactive");
		assert.equal(metadata?.autoExit, true);
		assert.equal(metadata?.async, false);

		const launchScript = readLaunchScript(logFile);
		const capsule = readLaunchCapsule(launchScript);
		assert.equal(capsule.overrides.PI_SUBAGENT_SURFACE, "t7");
	});

	void it("gives a forked interactive child its agent body with the task", async () => {
		const { logFile } = useFakeHerdrCore();
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "forked-interactive.md"),
			[
				"---",
				"name: forked-interactive",
				"mode: interactive",
				"session-mode: fork",
				"auto-exit: true",
				"spawning: false",
				"---",
				"Forked body: follow these steps.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);
		const agentDefs = loadAgentDefaultsForTest("forked-interactive", undefined, cwd);

		const params = enforceAgentFrontmatterForTest(
			{ name: "forked-child", title: "Forked child", task: "Check the forked task.", agent: "forked-interactive" },
			agentDefs,
		);

		const running = await launchInteractiveSubagent(
			params,
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{ getContextWindow: () => 4096, getShellReadyDelayMs: () => 0 },
		);

		assert.equal(readSubagentLaunchMetadataForTest(running.sessionFile)?.sessionMode, "fork");
		const capsule = readLaunchCapsule(readLaunchScript(logFile));
		const taskArg = capsule.args.find((arg: string) => arg.startsWith("@"));
		assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
		const taskArtifact = readFileSync(taskArg.slice(1), "utf8");
		assert.match(taskArtifact, /Forked body: follow these steps\./);
		assert.match(taskArtifact, /Check the forked task\./);
	});

	void it("gives a forked interactive child the roster of the siblings its rules allow", async () => {
		const { logFile } = useFakeHerdrCore();
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		bindTopLevelTree(extensionContext({ cwd, sessionManager: SessionManager.create(cwd, cwd) }), {});
		runningSubagents.set("a1", {
			id: "a1",
			name: "scout",
			agent: "scout",
			task: "t",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: 0,
			sessionFile: "/s/a1.jsonl",
			launchMetadata: { version: 1, mode: "background", messageFrom: "siblings" },
		});

		try {
			mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi", "agents", "forked-interactive.md"),
				[
					"---",
					"name: forked-interactive",
					"mode: interactive",
					"session-mode: fork",
					"auto-exit: true",
					"spawning: false",
					"message-to: parent, siblings",
					"---",
					"Forked body.",
				].join("\n"),
			);
			const parentSession = writeParentSession(cwd);
			const agentDefs = loadAgentDefaultsForTest("forked-interactive", undefined, cwd);

			const params = enforceAgentFrontmatterForTest(
				{ name: "forked-child", title: "Forked child", task: "Check the forked task.", agent: "forked-interactive" },
				agentDefs,
			);

			await launchInteractiveSubagent(
				params,
				{
					cwd,
					isProjectTrusted: trustProjectForTest(cwd),
					sessionManager: {
						getSessionFile: () => parentSession,
						getSessionId: () => "parent-session-id",
						getLeafId: () => "asst-001",
					},
				},
				{ getContextWindow: () => 4096, getShellReadyDelayMs: () => 0 },
			);

			const capsule = readLaunchCapsule(readLaunchScript(logFile));
			const taskArg = capsule.args.find((arg: string) => arg.startsWith("@"));
			assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
			assert.match(
				readFileSync(taskArg.slice(1), "utf8"),
				/Check the forked task\.\n\nRunning siblings you may message with subagent_message: scout \(scout, id [0-9a-f]{8}\)\./,
			);
		} finally {
			runningSubagents.clear();
			leaveTopLevelTree("quit");
		}
	});

	void it("launches interactive children with resolved capability, model, and lifecycle facts", async () => {
		const { logFile } = useFakeHerdrCore();
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		const agentConfigDir = join(cwd, "agent-config");
		process.env.PI_CODING_AGENT_DIR = agentConfigDir;
		mkdirSync(join(agentConfigDir, "agents"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(join(agentConfigDir, "SYSTEM.md"), "marker: global system");
		writeFileSync(join(cwd, ".pi", "SYSTEM.md"), "marker: project system");
		const skillDir = join(cwd, ".pi", "skills", "review");
		mkdirSync(skillDir, { recursive: true });
		const skillFile = join(skillDir, "SKILL.md");
		writeFileSync(
			skillFile,
			["---", "name: review", "description: Review skill fixture.", "---", "Review skill body token."].join("\n"),
		);
		writeFileSync(
			join(cwd, ".pi", "agents", "capability-lifecycle.md"),
			[
				"---",
				"name: capability-lifecycle",
				"model: zai-messages/glm-5-turbo",
				"thinking: off",
				"auto-exit: true",
				"async: false",
				"parent-close-policy: continue",
				"tools: read,grep",
				"deny-tools: grep,find",
				"extensions: none",
				"skills: review",
				"inject-skills: review",
				"trust-project: true",
				"spawning: false",
				"no-context-files: true",
				"---",
				"Preserve capability and lifecycle facts.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);

		const baseParams = {
			name: "capability-child",
			title: "Capability child",
			task: "Check capability launch parity.",
			agent: "capability-lifecycle",
		};

		const agentDefs = loadAgentDefaultsForTest("capability-lifecycle", undefined, cwd, cwd);
		const effectiveParams = enforceAgentFrontmatterForTest(baseParams, agentDefs);
		assert.equal(effectiveParams.async, false);
		assert.equal(effectiveParams.blocking, true);
		const contextWindowRefs: Array<string | undefined> = [];

		const running = await launchInteractiveSubagent(
			effectiveParams,
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				parentModelRef: "parent/provider-model",
				parentThinking: "medium",
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{
				getContextWindow: (model) => {
					contextWindowRefs.push(model);

					return model === "zai-messages/glm-5-turbo" ? 8192 : undefined;
				},
				getShellReadyDelayMs: () => 0,
			},
		);

		assert.equal(running.mode, "interactive");
		assert.equal(running.surface, "t7");
		assert.equal(running.autoExit, true);
		assert.equal(running.async, false);
		assert.equal(running.blocking, true);
		assert.equal(running.parentClosePolicy, "continue");
		assert.equal(running.model, "zai-messages/glm-5-turbo");
		assert.equal(running.modelRef, "zai-messages/glm-5-turbo:off");
		assert.equal(running.modelContextWindow, 8192);
		assert.deepEqual(contextWindowRefs, ["zai-messages/glm-5-turbo"]);

		const metadata = readSubagentLaunchMetadataForTest(running.sessionFile);
		assert.equal(metadata?.mode, "interactive");
		assert.equal(metadata?.autoExit, true);
		assert.equal(metadata?.async, false);
		assert.equal(metadata?.parentClosePolicy, "continue");
		assert.equal(metadata?.model, "zai-messages/glm-5-turbo");
		assert.equal(metadata?.thinking, "off");
		assert.equal(metadata?.modelRef, "zai-messages/glm-5-turbo:off");
		assert.equal(metadata?.definitionModel, "zai-messages/glm-5-turbo");
		assert.equal(metadata?.definitionThinking, "off");
		assert.equal(metadata?.modelSource, "agent");
		assert.equal(metadata?.tools, "read,grep");
		assert.equal(metadata?.skills, "review");
		assert.equal(metadata?.injectSkills, "review");
		assert.deepEqual(metadata?.extensions, []);
		assert.deepEqual(metadata?.denyTools, ["subagent", "subagent_resume", "subagent_kill", "grep", "find"]);
		assert.equal(metadata?.noContextFiles, true);
		assert.equal(metadata?.inheritAppendSystem, false);

		assert.match(childRun(logFile), / --outlive-parent /);
		const launchScript = readLaunchScript(logFile);
		const capsule = readLaunchCapsule(launchScript);
		assert.equal(capsule.overrides.PI_SUBAGENT_AUTO_EXIT, "1");
		assert.equal(capsule.overrides.PI_DENY_TOOLS, "subagent,subagent_resume,subagent_kill,grep,find");
		assert.equal(capsule.overrides.PI_SUBAGENT_EXTENSIONS, "");
		const modelIndex = capsule.args.indexOf("--model");
		assert.notEqual(modelIndex, -1);
		assert.deepEqual(capsule.args.slice(modelIndex, modelIndex + 4), [
			"--model",
			"zai-messages/glm-5-turbo",
			"--thinking",
			"off",
		]);
		assert.ok(capsule.args.includes("--no-context-files"));
		const appendIndex = capsule.args.indexOf("--append-system-prompt");
		assert.notEqual(appendIndex, -1);
		assert.equal(capsule.args[appendIndex + 1], "");
		const systemIndex = capsule.args.indexOf("--system-prompt");
		assert.notEqual(systemIndex, -1);
		assert.equal(capsule.args[systemIndex + 1], join(agentConfigDir, "SYSTEM.md"));
		const noExtIndex = capsule.args.indexOf("--no-extensions");
		assert.notEqual(noExtIndex, -1);
		assert.equal(capsule.args[noExtIndex + 1], "-e");
		assert.ok(capsule.args[noExtIndex + 2].endsWith("/tools/subagent-done.ts"));
		const toolsIndex = capsule.args.indexOf("--tools");
		assert.notEqual(toolsIndex, -1);
		assert.equal(capsule.args[toolsIndex + 1], "read,grep,subagent_done,subagent_message,subagent_wait_answer");
		const excludeIndex = capsule.args.indexOf("--exclude-tools");
		assert.notEqual(excludeIndex, -1);
		assert.equal(capsule.args[excludeIndex + 1], "subagent,subagent_resume,subagent_kill,grep,find");
		const skillIndex = capsule.args.indexOf("--skill");
		assert.notEqual(skillIndex, -1);
		assert.equal(capsule.args[skillIndex + 1], skillFile);
		assert.doesNotMatch(launchScript, /PI_SUBAGENT_AUTO_EXIT=/);
		assert.doesNotMatch(launchScript, /PI_DENY_TOOLS=/);

		const taskArg = capsule.args.find((arg: string) => arg.startsWith("@"));
		assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
		const taskArtifact = readFileSync(taskArg.slice(1), "utf8");
		assert.match(taskArtifact, /<skill name="review">/);
		assert.match(taskArtifact, /Review skill body token\./);
		assert.match(taskArtifact, /Complete your task autonomously\./);
		assert.match(taskArtifact, /FINAL assistant message should summarize what you accomplished\./);
	});

	void it("starts a herdr-core child that outlives its parent when its parent-close-policy is continue", async () => {
		clearLaunchEnv();
		const logFile = useOnlyFakeHerdrCore(createTestDir());
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-config");
		mkdirSync(join(cwd, "agent-config", "agents"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "keeps-running.md"),
			["---", "name: keeps-running", "auto-exit: true", "parent-close-policy: continue", "---", "Keep running."].join(
				"\n",
			),
		);
		const parentSession = writeParentSession(cwd);
		const agentDefs = loadAgentDefaultsForTest("keeps-running", undefined, cwd);

		const running = await launchInteractiveSubagent(
			enforceAgentFrontmatterForTest(
				{ name: "kept-child", title: "Kept child", task: "Keep running.", agent: "keeps-running" },
				agentDefs,
			),
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				parentModelRef: "parent/provider-model",
				parentThinking: "medium",
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{ getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 },
		);

		assert.equal(running.surface, "t7");
		assert.equal(running.parentClosePolicy, "continue");
		assert.ok(
			herdrCoreCalls(logFile).some((line) =>
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+ --outlive-parent --label pi-subagents\.child\.v1=1$/.test(
					line,
				),
			),
			herdrCoreCalls(logFile).join("\n"),
		);
	});

	void it("closes the herdr-core child terminal it started when the launch command never arrives", async () => {
		clearLaunchEnv();
		const logFile = useOnlyFakeHerdrCore(createTestDir());
		process.env.FAKE_HC_SEND_EXIT = "9";
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-config");
		mkdirSync(join(cwd, "agent-config", "agents"), { recursive: true });
		const parentSession = writeParentSession(cwd);

		await assert.rejects(
			launchInteractiveSubagent(
				{ name: "unsent-child", title: "Unsent child", task: "Never runs.", agent: "general" },
				{
					cwd,
					isProjectTrusted: trustProjectForTest(cwd),
					parentModelRef: "parent/provider-model",
					parentThinking: "medium",
					sessionManager: {
						getSessionFile: () => parentSession,
						getSessionId: () => "parent-session-id",
						getLeafId: () => "asst-001",
					},
				},
				{ getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 },
			),
			/herdr-core send t7 failed: send refused/,
		);

		const calls = herdrCoreCalls(logFile);
		assert.deepEqual(calls.slice(-2), ["kill t7", "rm t7"], calls.join("\n"));
	});

	void it("runs background launches as plain processes outside a herdr-core terminal", async () => {
		const { dir, logFile: herdrCoreLogFile } = useFakeHerdrCore();
		delete process.env.HC_TERMINAL_ID;
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		const childCwd = join(cwd, "background-workspace");
		mkdirSync(childCwd, { recursive: true });
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "bg-agent.md"),
			[
				"---",
				"name: bg-agent",
				"auto-exit: false",
				"session-mode: lineage-only",
				"trust-project: true",
				"report-context-usage: false",
				"cwd: background-workspace",
				"env: |",
				"  CUSTOM_ENV=from-background-agent",
				"flags: --background-flag",
				"---",
				"Run in the background.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);
		const childLogFile = join(cwd, "background-child.log");

		const fakePi = writeExecutable(
			dir,
			"fake-pi",
			`#!/bin/sh
{
  printf 'PWD=%s\n' "$PWD"
  printf 'ARGS=%s\n' "$*"
  printf 'CUSTOM_ENV=%s\n' "\${CUSTOM_ENV-}"
  printf 'AUTO_EXIT=%s\n' "\${PI_SUBAGENT_AUTO_EXIT-}"
  printf 'SURFACE=%s\n' "\${PI_SUBAGENT_SURFACE-}"
} >> "${childLogFile}"
`,
		);

		process.env.PI_SUBAGENT_PI_COMMAND = fakePi;

		const running = await launchBackgroundSubagentWithRuntime(
			{
				name: "background-child",
				title: "Background child",
				task: "Check background launch isolation.",
				agent: "bg-agent",
			},
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{ getContextWindow: () => 2048 },
		);

		const childLog = await readNonEmptyFileEventually(
			childLogFile,
			(text) => text.includes("CUSTOM_ENV=") && text.includes("SURFACE="),
		);

		assert.equal(running.mode, "background");
		assert.equal(running.autoExit, true);
		assert.equal(running.surface, undefined);
		assert.equal(running.modelContextWindow, 2048);
		assert.equal(running.reportContextUsage, false);
		assert.equal(readSubagentLaunchMetadataForTest(running.sessionFile)?.reportContextUsage, false);
		const expectedChildCwd = realpathSync(childCwd);
		const escapedChildCwd = expectedChildCwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		assert.match(childLog, new RegExp(`PWD=${escapedChildCwd}`));
		assert.match(childLog, /CUSTOM_ENV=from-background-agent/);
		assert.match(childLog, /AUTO_EXIT=1/);
		assert.match(childLog, /SURFACE=\n/);
		assert.match(childLog, /--no-approve/);
		assert.match(childLog, /--background-flag/);
		assert.match(childLog, /--append-system-prompt\s{2}--no-approve/);
		assert.equal(existsSync(herdrCoreLogFile), false, "no herdr-core call");
	});
});
