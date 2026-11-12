import { spawn, spawnSync } from "node:child_process";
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
	enforceAgentFrontmatterForTest,
	existsSync,
	extensionContext,
	herdrCoreCalls,
	it,
	join,
	loadAgentDefaultsForTest,
	MODEL_CHANGE,
	mkdirSync,
	readNonEmptyFileEventually,
	readFileSync,
	readSubagentLaunchMetadataForTest,
	SESSION_HEADER,
	USER_MSG,
	writeExecutable,
	useOnlyFakeHerdrCore,
	writeFileSync,
} from "../support/index.ts";

function clearMuxRuntimeEnv(): void {
	delete process.env.CMUX_SOCKET_PATH;
	delete process.env.CMUX_SURFACE_ID;
	delete process.env.TMUX;
	delete process.env.TMUX_PANE;
	delete process.env.WEZTERM_PANE;
	delete process.env.WEZTERM_UNIX_SOCKET;
	delete process.env.ZELLIJ;
	delete process.env.ZELLIJ_SESSION_NAME;
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_PANE_ID;
	delete process.env.HERDR_TAB_ID;
	delete process.env.HERDR_WORKSPACE_ID;
	delete process.env.PI_SUBAGENT_MUX;
	delete process.env.PI_SUBAGENT_HERDR_PLACEMENT;
	delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
	delete process.env.PI_SUBAGENT_HERDR_MIN_ROWS;
	delete process.env.PI_SUBAGENT_PI_COMMAND;
	delete process.env.PI_SUBAGENT_NAME;
	delete process.env.PI_SUBAGENT_SESSION;
	delete process.env.PI_SUBAGENT_SURFACE;
}

function writeFakeHerdr(dir: string): string {
	const logFile = join(dir, "herdr.log");
	writeFileSync(logFile, "");
	writeExecutable(
		dir,
		"herdr",
		`#!/bin/sh
printf '%s\n' "$*" >> "${logFile}"

if [ "$*" = "status server --json" ]; then
  printf '%s\n' '{"status":"running","running":true,"compatible":true,"protocol":17,"version":"0.7.5"}'
  exit 0
fi

if [ "$*" = "pane current --current" ]; then
  printf '%s\n' '{"id":"cli:pane:current","result":{"type":"pane_current","pane":{"pane_id":"w1:p1","tab_id":"w1:t1","workspace_id":"w1","cwd":"/parent","foreground_cwd":"/parent","focused":true}}}'
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "layout" ]; then
  printf '%s\n' '{"id":"cli:pane:layout","result":{"type":"pane_layout","layout":{"area":{"height":52,"width":120,"x":0,"y":0},"focused_pane_id":"w1:p1","panes":[{"focused":true,"pane_id":"w1:p1","rect":{"height":52,"width":120,"x":0,"y":0}}],"splits":[],"tab_id":"w1:t1","workspace_id":"w1","zoomed":false}}}'
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "split" ]; then
  printf '%s\n' '{"id":"cli:pane:split","result":{"type":"pane_split","pane":{"pane_id":"w1:p2","tab_id":"w1:t1","workspace_id":"w1","cwd":"/child","focused":false}}}'
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "rename" ]; then
  printf '%s\n' '{"id":"cli:pane:rename","result":{"type":"pane_renamed"}}'
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "close" ]; then
  printf '%s\n' '{"id":"cli:pane:close","result":{"type":"pane_closed"}}'
  exit 0
fi

if [ "$1" = "tab" ] && [ "$2" = "create" ]; then
  printf '%s\n' '{"id":"cli:tab:create","result":{"type":"tab_created","tab":{"tab_id":"w1:t2","workspace_id":"w1","label":"Child","focused":false,"pane_count":1},"root_pane":{"pane_id":"w1:p2","tab_id":"w1:t2","workspace_id":"w1","cwd":"/child","focused":false}}}'
  exit 0
fi

if [ "$1" = "tab" ] && [ "$2" = "list" ]; then
  printf '%s\n' '{"id":"cli:tab:list","result":{"type":"tab_list","tabs":[{"tab_id":"w1:t1","workspace_id":"w1","label":"Parent","focused":true,"pane_count":1},{"tab_id":"w1:t2","workspace_id":"w1","label":"Child","focused":false,"pane_count":1}]}}'
  exit 0
fi

if [ "$1" = "tab" ] && [ "$2" = "rename" ]; then
  printf '%s\n' '{"id":"cli:tab:rename","result":{"type":"tab_renamed"}}'
  exit 0
fi

if [ "$1" = "tab" ] && [ "$2" = "close" ]; then
  printf '%s\n' '{"id":"cli:tab:close","result":{"type":"tab_closed"}}'
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "run" ]; then
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "send-text" ]; then
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "send-keys" ]; then
  exit 0
fi

printf '%s\n' '{"error":{"code":"unknown_command","message":"unsupported fake herdr command"}}'
exit 1
`,
	);

	return logFile;
}

interface FakeHerdr {
	dir: string;
	logFile: string;
}

function useFakeHerdr(): FakeHerdr {
	const dir = createTestDir();
	const logFile = writeFakeHerdr(dir);
	clearMuxRuntimeEnv();
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "w1:p1";
	process.env.PATH = dir;

	return { dir, logFile };
}

function writeParentSession(dir: string): string {
	return createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
}

function extractCapsulePath(commandText: string): string {
	const match = commandText.match(/run-child\.mjs' '([^']+)'/);

	if (!match?.[1]) throw new Error("Expected Herdr launch command to invoke the capsule launcher");

	return match[1];
}

function readLaunchCapsule(launchScript: string): {
	args: string[];
	overrides: Record<string, string>;
	parentEnv: Record<string, string>;
	cwd?: string;
} {
	return JSON.parse(readFileSync(extractCapsulePath(launchScript), "utf8"));
}

function extractHerdrRunScriptPath(log: string): string {
	const match = log.match(/pane run w1:p2 '([^']+)'/);

	if (!match?.[1]) throw new Error("Expected Herdr launch command to run a staged shell script");

	return match[1];
}

function readHerdrRunScript(log: string): string {
	return readFileSync(extractHerdrRunScriptPath(log), "utf8");
}

void describe("Herdr interactive launch parity", () => {
	void it("records child exit status through a direct sentinel before staged Herdr scripts exit", async () => {
		const originalPath = process.env.PATH;
		const { dir, logFile } = useFakeHerdr();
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
			const log = readFileSync(logFile, "utf8");
			const launchScriptPath = extractHerdrRunScriptPath(log);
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
			// The capsule is one-shot: a re-run still records a sentinel status, not a stale 42.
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

	void it("launches interactive Herdr children with resolved cwd, session, approval, and surface facts", async () => {
		const { logFile } = useFakeHerdr();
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
		assert.equal(running.surface, "w1:p2");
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

		const log = readFileSync(logFile, "utf8");
		assert.match(log, /status server --json/);
		assert.match(log, /pane current --current/);
		assert.match(log, /pane layout --pane w1:p1/);
		assert.match(log, /pane split w1:p1 --direction right --ratio 0\.5 --cwd .* --no-focus/);
		assert.match(log, /pane rename w1:p2 \[path-session\] Path session child/);
		assert.doesNotMatch(log, /tab create|tab rename/);
		assert.match(log, /pane run w1:p2 /);
		assert.doesNotMatch(log, /pane send-keys w1:p2 Enter/);
		const launchScript = readHerdrRunScript(log);
		assert.match(launchScript, new RegExp(`cd '${childCwd.replace(/'/g, "'\\''")}' &&`));
		const capsule = readLaunchCapsule(launchScript);
		assert.equal(capsule.cwd, childCwd);
		const sessionIndex = capsule.args.indexOf("--session");
		assert.notEqual(sessionIndex, -1);
		assert.equal(capsule.args[sessionIndex + 1], running.sessionFile);
		assert.ok(capsule.args.includes("--no-session"));
		assert.ok(capsule.args.includes("--approve"));
		assert.equal(capsule.overrides.CUSTOM_ENV, "from-agent");
		assert.equal(capsule.overrides.PI_SUBAGENT_SURFACE, "w1:p2");
		const alphaIndex = capsule.args.indexOf("--alpha");
		assert.notEqual(alphaIndex, -1);
		assert.equal(capsule.args[alphaIndex + 1], "two words");
		// The observable pane command must not carry env material.
		assert.doesNotMatch(launchScript, /CUSTOM_ENV=/);
		assert.doesNotMatch(launchScript, /PI_SUBAGENT_SURFACE=/);
	});

	void it("AC2/AC6: launches an interactive child with the implied built-ins before flags: --tools", async () => {
		const { logFile } = useFakeHerdr();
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
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{ getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 },
		);

		const { args } = readLaunchCapsule(readHerdrRunScript(readFileSync(logFile, "utf8")));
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

		// Generated tool arguments come first; the flag after them is the one Pi keeps.
		const toolFlags = args.flatMap((arg, index) => (arg === "--tools" ? [args[index + 1]] : []));

		assert.equal(toolFlags.length, 2);
		assert.match(toolFlags[0], /^read,codemode,mcp__\*,subagent_done/);
		// Ticket 04: a non-spawning child keeps the tool that messages its parent in its narrowed allowlist.
		assert.equal(toolFlags[0].split(",").includes("subagent_message"), true);
		assert.equal(toolFlags[1], "read,codemode");
		assert.equal(args.includes("--no-mcp"), false);

		assert.deepEqual(readSubagentLaunchMetadataForTest(running.sessionFile)?.extensions, [
			join(cwd, "x.ts"),
			"builtin:codemode",
			"builtin:mcp",
		]);
	});

	void it("uses an agent env Herdr placement policy before creating the child surface", async () => {
		const { logFile } = useFakeHerdr();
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
				"Use a dedicated Herdr tab.",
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

		assert.equal(running.surface, "w1:p2");
		assert.equal(readSubagentLaunchMetadataForTest(running.sessionFile)?.herdrPlacementPolicy, "tab");
		const log = readFileSync(logFile, "utf8");
		assert.doesNotMatch(log, /pane layout|pane split/);
		assert.match(log, /tab create --workspace w1/);
	});

	void it("honors an explicit Herdr mux preference at the launch seam", async () => {
		const { logFile } = useFakeHerdr();
		process.env.PI_SUBAGENT_MUX = "herdr";
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "forced-herdr.md"),
			[
				"---",
				"name: forced-herdr",
				"mode: interactive",
				"auto-exit: true",
				"async: false",
				"spawning: false",
				"---",
				"Launch through explicitly forced Herdr.",
			].join("\n"),
		);
		const parentSession = writeParentSession(cwd);

		const baseParams = {
			name: "forced-herdr-child",
			title: "Forced Herdr child",
			task: "Check forced Herdr launch parity.",
			agent: "forced-herdr",
		};

		const agentDefs = loadAgentDefaultsForTest("forced-herdr", undefined, cwd);
		const effectiveParams = enforceAgentFrontmatterForTest(baseParams, agentDefs);
		assert.equal(effectiveParams.async, false);
		assert.equal(effectiveParams.blocking, true);

		const running = await launchInteractiveSubagent(
			effectiveParams,
			{
				cwd,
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
		assert.equal(running.surface, "w1:p2");
		assert.equal(running.async, false);
		assert.equal(running.blocking, true);
		assert.equal(running.autoExit, true);

		const metadata = readSubagentLaunchMetadataForTest(running.sessionFile);
		assert.equal(metadata?.mode, "interactive");
		assert.equal(metadata?.autoExit, true);
		assert.equal(metadata?.async, false);

		const log = readFileSync(logFile, "utf8");
		assert.match(log, /status server --json/);
		assert.match(log, /pane current --current/);
		assert.match(log, /pane split w1:p1 --direction right --ratio 0\.5 --cwd .* --no-focus/);
		assert.match(log, /pane rename w1:p2 \[forced-herdr\] Forced herdr child/);
		assert.doesNotMatch(log, /tab create|tab rename/);
		assert.match(log, /pane run w1:p2 /);
		assert.doesNotMatch(log, /pane send-keys w1:p2 Enter/);
		const launchScript = readHerdrRunScript(log);
		const capsule = readLaunchCapsule(launchScript);
		assert.equal(capsule.overrides.PI_SUBAGENT_SURFACE, "w1:p2");
	});

	void it("gives a forked interactive child its agent body with the task", async () => {
		const { logFile } = useFakeHerdr();
		process.env.PI_SUBAGENT_MUX = "herdr";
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
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{ getContextWindow: () => 4096, getShellReadyDelayMs: () => 0 },
		);

		assert.equal(readSubagentLaunchMetadataForTest(running.sessionFile)?.sessionMode, "fork");
		const capsule = readLaunchCapsule(readHerdrRunScript(readFileSync(logFile, "utf8")));
		const taskArg = capsule.args.find((arg: string) => arg.startsWith("@"));
		assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
		const taskArtifact = readFileSync(taskArg.slice(1), "utf8");
		assert.match(taskArtifact, /Forked body: follow these steps\./);
		assert.match(taskArtifact, /Check the forked task\./);
	});

	// Review round 1: the fork task form carries the sibling roster line too (ADR 0006, "Topology and the tool", item 6).
	void it("gives a forked interactive child the roster of the siblings its rules allow", async () => {
		const { logFile } = useFakeHerdr();
		process.env.PI_SUBAGENT_MUX = "herdr";
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		// The top-level session's tree, which the launch passes on in PI_SUBAGENT_TREE_DIR.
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
					sessionManager: {
						getSessionFile: () => parentSession,
						getSessionId: () => "parent-session-id",
						getLeafId: () => "asst-001",
					},
				},
				{ getContextWindow: () => 4096, getShellReadyDelayMs: () => 0 },
			);

			const capsule = readLaunchCapsule(readHerdrRunScript(readFileSync(logFile, "utf8")));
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

	void it("launches interactive Herdr children with resolved capability, model, and lifecycle facts", async () => {
		const { logFile } = useFakeHerdr();
		const cwd = createTestDir();
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifacts");
		const agentConfigDir = join(cwd, "agent-config");
		process.env.PI_CODING_AGENT_DIR = agentConfigDir;
		mkdirSync(join(agentConfigDir, "agents"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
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
				"deny-tools: grep,set_tab_title",
				"extensions: none",
				"skills: review",
				"inject-skills: review",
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

		const agentDefs = loadAgentDefaultsForTest("capability-lifecycle", undefined, cwd);
		const effectiveParams = enforceAgentFrontmatterForTest(baseParams, agentDefs);
		assert.equal(effectiveParams.async, false);
		assert.equal(effectiveParams.blocking, true);
		const contextWindowRefs: Array<string | undefined> = [];

		const running = await launchInteractiveSubagent(
			effectiveParams,
			{
				cwd,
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
		assert.equal(running.surface, "w1:p2");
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
		assert.deepEqual(metadata?.denyTools, ["subagent", "subagent_resume", "subagent_kill", "grep", "set_tab_title"]);
		assert.equal(metadata?.noContextFiles, true);
		assert.equal(metadata?.inheritAppendSystem, false);

		const log = readFileSync(logFile, "utf8");
		assert.match(log, /pane split w1:p1 --direction right --ratio 0\.5 --cwd .* --no-focus/);
		assert.match(log, /pane rename w1:p2 \[capability-lifecycle\] Capability child/);
		assert.doesNotMatch(log, /tab create|tab rename/);
		assert.match(log, /pane run w1:p2 /);
		assert.doesNotMatch(log, /pane send-keys w1:p2 Enter/);
		const launchScript = readHerdrRunScript(log);
		const capsule = readLaunchCapsule(launchScript);
		assert.equal(capsule.overrides.PI_SUBAGENT_AUTO_EXIT, "1");
		assert.equal(capsule.overrides.PI_DENY_TOOLS, "subagent,subagent_resume,subagent_kill,grep,set_tab_title");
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
		const noExtIndex = capsule.args.indexOf("--no-extensions");
		assert.notEqual(noExtIndex, -1);
		assert.equal(capsule.args[noExtIndex + 1], "-e");
		assert.ok(capsule.args[noExtIndex + 2].endsWith("/tools/subagent-done.ts"));
		const toolsIndex = capsule.args.indexOf("--tools");
		assert.notEqual(toolsIndex, -1);
		// Ticket 14: a narrowed allowlist keeps the protocol tool subagent_wait_answer (src/tools/policy.ts); only a background child registers it.
		assert.equal(capsule.args[toolsIndex + 1], "read,grep,subagent_done,subagent_message,subagent_wait_answer");
		const excludeIndex = capsule.args.indexOf("--exclude-tools");
		assert.notEqual(excludeIndex, -1);
		assert.equal(capsule.args[excludeIndex + 1], "subagent,subagent_resume,subagent_kill,grep,set_tab_title");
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
		assert.doesNotMatch(taskArtifact, /set_tab_title/);
	});

	void it("starts a herdr-core child that outlives its parent when its parent-close-policy is continue", async () => {
		clearMuxRuntimeEnv();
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
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+ --outlive-parent$/.test(line),
			),
			herdrCoreCalls(logFile).join("\n"),
		);
	});

	void it("closes the herdr-core child terminal it started when the launch command never arrives", async () => {
		clearMuxRuntimeEnv();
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

	void it("keeps background launches independent of Herdr mux availability", async () => {
		const { dir, logFile: herdrLogFile } = useFakeHerdr();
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
		assert.equal(readFileSync(herdrLogFile, "utf8"), "");
	});
});
