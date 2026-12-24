import { setTimeout as delay } from "node:timers/promises";
import { trustProjectForTest } from "../support/project-trust.ts";
import { existsSync, readdirSync, rmSync } from "node:fs";
import type { Model, TextContent } from "@earendil-works/pi-ai";
import { type BeforeAgentStartEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { shouldUseBackgroundLaunch } from "../../src/launch/policy.ts";
import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { getLiveSlotCount } from "../../src/launch/spawn-width.ts";
import { isTerminalRunState, readVerifiedRunManifest } from "../../src/vf/run/types.ts";
import { isPidAlive } from "../../src/process/pid-liveness.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/launch/tool/subagent-tools.ts";
import { applySynchronousLaunchPolicy, getBackgroundAutoExitWarning } from "../../src/tools/policy.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../../src/types.ts";
import { detailsOf, textOf } from "../support/report-details.ts";
import {
	assert,
	afterEach,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";
import { extensionContext, recordingUi, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { subagentsExtension } from "../support/project.ts";
import { rendererTheme } from "../support/theme.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { gitRun, setupVerifiedRunFixture } from "../support/verified-runs.ts";
import { getLaunchedSubagentResult } from "../../src/wiring.ts";
import { resetSubagentState, setRunningSubagent } from "../support/running-subagents.ts";

isolateAmbientSpawnGrant();

function parentSessionManager(file = "/tmp/parent.jsonl") {
	const manager = SessionManager.inMemory();
	manager.setSessionFile(file);

	return manager;
}

const parentModel: Model<"anthropic-messages"> = {
	id: "model",
	name: "Parent fixture",
	provider: "provider",
	api: "anthropic-messages",
	baseUrl: "https://invalid.example",
	reasoning: false,
	input: ["text"],
	contextWindow: 200_000,
	maxTokens: 8_192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

type LaunchRecord = {
	kind: "background" | "interactive";
	params: SubagentParamsInput;
	context: { autoExit?: boolean; parentModelRef?: string; parentThinking?: string };
};

function makeRunning(params: SubagentParamsInput, mode: "background" | "interactive") {
	const runningSubagent: RunningSubagent = {
		id: `${mode}-child`,
		name: params.name,
		task: params.task,
		title: params.title,
		agent: params.agent,
		mode,
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		blocking: params.blocking,
		async: params.async,
		startTime: Date.now(),
		sessionFile: `/tmp/${mode}-child.jsonl`,
	};

	return runningSubagent;
}

function makeLaunchRuntime(
	defs: AgentDefaults,
	records: LaunchRecord[],
	watchKinds: Array<"background" | "interactive"> = [],
) {
	const launch = async (
		params: SubagentParamsInput,
		context: { autoExit?: boolean; parentModelRef?: string; parentThinking?: string },
		kind: "background" | "interactive",
	) => {
		records.push({ kind, params: { ...params }, context });
		const running = makeRunning(params, kind);
		setRunningSubagent(running);

		return running;
	};

	const watch = async (running: RunningSubagent, kind: "background" | "interactive") => {
		watchKinds.push(kind);

		const subagentResult: SubagentResult = {
			name: running.name,
			task: running.task,
			summary: `${kind} result`,
			summarySource: "subagent",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 1,
		};

		return subagentResult;
	};

	const subagentToolRuntime: SubagentToolRuntime = {
		loadAgentDefaults: () => defs,
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: (params, context) => launch(params, context, "background"),
		launchSubagent: (params, context) => launch(params, context, "interactive"),
		watchBackgroundSubagent: (running) => watch(running, "background"),
		watchSubagent: (running) => watch(running, "interactive"),
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: (running, signal) => getLaunchedSubagentResult(running, signal),
		stopRunningSubagent: async () => {},
	};

	return subagentToolRuntime;
}

const SUPERVISOR_EXIT_BOUND_MS = 20_000;

async function settleVerifiedSupervisors(artifactRoot: string) {
	const runDirs: string[] = [];

	const projectsDir = join(artifactRoot, "projects");

	for (const project of existsSync(projectsDir) ? readdirSync(projectsDir) : []) {
		const runsDir = join(projectsDir, project, "verified-runs");

		if (existsSync(runsDir)) runDirs.push(...readdirSync(runsDir).map((run) => join(runsDir, run)));
	}

	const deadline = Date.now() + SUPERVISOR_EXIT_BOUND_MS;

	for (const runDir of runDirs) {
		let manifest = readVerifiedRunManifest(runDir);

		while (Date.now() < deadline && !(isTerminalRunState(manifest.state) && !isPidAlive(manifest.lease?.pid))) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Poll: each manifest read follows the previous sleep.
			await delay(50);
			manifest = readVerifiedRunManifest(runDir);
		}

		const pid = manifest.lease?.pid;

		if (pid && isPidAlive(pid)) process.kill(pid, "SIGKILL");
	}
}

async function withFakeHerdrCore<T>(available: boolean, run: () => Promise<T>) {
	const dir = createTestDir();

	if (available) writeExecutable(dir, "herdr-core", "#!/bin/sh\nexit 0\n");
	const savedPath = process.env.PATH;
	const savedTerminal = process.env.HC_TERMINAL_ID;
	const savedAppHome = process.env.HERDR_APP_HOME;
	process.env.PATH = available ? `${dir}:${savedPath ?? ""}` : dir;
	process.env.HC_TERMINAL_ID = "t1";
	process.env.HERDR_APP_HOME = dir;

	try {
		return await run();
	} finally {
		if (savedAppHome === undefined) delete process.env.HERDR_APP_HOME;
		else process.env.HERDR_APP_HOME = savedAppHome;

		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;

		if (savedTerminal === undefined) delete process.env.HC_TERMINAL_ID;
		else process.env.HC_TERMINAL_ID = savedTerminal;
	}
}

function registerCoreTool(runtime: SubagentToolRuntime) {
	const recorder = new ExtensionRecorder();
	registerSubagentCoreTools(recorder, () => true, runtime);
	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return tool;
}

void describe("coordinator-turn launch hardening", () => {
	afterEach(() => resetSubagentState());

	void it("separates explicit background, verifier, and UI launch causes", async () => {
		await withFakeHerdrCore(true, async () => {
			assert.equal(shouldUseBackgroundLaunch({ background: false }, { mode: "background" }, true), false);
			assert.equal(shouldUseBackgroundLaunch({ background: true }, { mode: "interactive" }, true), true);
			assert.equal(
				shouldUseBackgroundLaunch({ background: false }, { mode: "interactive", llmAsVerifier: true }, true),
				true,
			);
			assert.equal(shouldUseBackgroundLaunch({}, { mode: "interactive" }, true), false);
			assert.equal(shouldUseBackgroundLaunch({}, { mode: "interactive" }, false), true);
		});
	});

	void it("warns only when a background definition disables auto-exit", () => {
		assert.equal(getBackgroundAutoExitWarning(null, true), null);
		assert.equal(getBackgroundAutoExitWarning({ autoExit: true }, true), null);
		assert.equal(getBackgroundAutoExitWarning({ autoExit: false }, false), null);
		const warning = getBackgroundAutoExitWarning({ autoExit: false }, true);
		assert.equal(warning?.name, "auto-exit");
		assert.equal(warning?.suggestion, "true");
		assert.match(warning?.message ?? "", /auto-exit: false is ignored/);
	});

	void it("keeps asynchronous background policy unchanged and forces headless sync when requested", () => {
		const params: SubagentParamsInput = {
			name: "background-child",
			task: "Return the report",
			title: "Background child",
			agent: "worker",
			async: true,
			blocking: false,
		};

		assert.equal(applySynchronousLaunchPolicy(params, { autoExit: false }, true, false), true);
		assert.deepEqual({ async: params.async, blocking: params.blocking }, { async: true, blocking: false });
		assert.equal(applySynchronousLaunchPolicy(params, { autoExit: true }, true, false), undefined);
		assert.equal(applySynchronousLaunchPolicy(params, { autoExit: false }, false, false), undefined);
		assert.equal(applySynchronousLaunchPolicy(params, { autoExit: false }, false, true), true);
		assert.deepEqual({ async: params.async, blocking: params.blocking }, { async: false, blocking: true });
	});

	void it("selects the interactive and print-mode launch paths, refuses a pane outside the Herdr app, and preserves launch context", async () => {
		const defs: AgentDefaults = { spawning: false, mode: "interactive", async: true };
		const records: LaunchRecord[] = [];
		const watchKinds: Array<"background" | "interactive"> = [];
		const runtime = makeLaunchRuntime(defs, records, watchKinds);
		const tool = registerCoreTool(runtime);

		const context = toolContext({
			hasUI: true,
			cwd: process.cwd(),
			isProjectTrusted: trustProjectForTest(process.cwd()),
			model: parentModel,
			sessionManager: parentSessionManager(),
		});

		await withFakeHerdrCore(true, async () => {
			const result = await tool.execute(
				"interactive-call",
				{ agent: "ui-child", name: "ui-child", title: "UI child", task: "Use the pane" },
				undefined,
				undefined,
				context,
			);

			assert.equal(detailsOf(result).status, "started");
		});

		assert.equal(records[0]?.kind, "interactive");
		assert.deepEqual(watchKinds, ["interactive"], "interactive launches must use the interactive watcher");
		assert.equal(records[0]?.context.parentModelRef, "provider/model");
		assert.equal(records[0]?.context.parentThinking, "off");
		assert.equal(records[0]?.context.autoExit, undefined);

		resetSubagentState();
		const unavailableRecords: LaunchRecord[] = [];
		const unavailableWatchKinds: Array<"background" | "interactive"> = [];
		const unavailableTool = registerCoreTool(makeLaunchRuntime(defs, unavailableRecords, unavailableWatchKinds));

		const refusal = {
			message:
				"Interactive subagents need the Herdr app (herdr-core + herdr-app); the Herdr TUI is not supported. Start Pi in a Herdr app pane to use ui-child. Get Herdr: https://herdr.dev",
		};

		const refusedCall = (background: boolean | undefined) =>
			unavailableTool.execute(
				"refused-call",
				{ agent: "ui-child", name: "ui-child", title: "Refused child", task: "Use a pane", background },
				undefined,
				undefined,
				context,
			);

		await withFakeHerdrCore(false, async () => {
			await assert.rejects(refusedCall(undefined), refusal);
			await assert.rejects(refusedCall(true), refusal, "background: true does not turn the refusal into a fallback");
		});
		assert.deepEqual(unavailableRecords, [], "a refused launch starts no child");
		assert.deepEqual(unavailableWatchKinds, []);

		resetSubagentState();
		const headlessRecords: LaunchRecord[] = [];
		const headlessWatchKinds: Array<"background" | "interactive"> = [];

		const headlessTool = registerCoreTool(
			makeLaunchRuntime({ ...defs, autoExit: true }, headlessRecords, headlessWatchKinds),
		);

		const result = await headlessTool.execute(
			"headless-call",
			{ agent: "ui-child", name: "ui-child", title: "Headless child", task: "Return the report" },
			undefined,
			undefined,
			{ ...context, hasUI: false },
		);

		assert.equal(headlessRecords[0]?.kind, "background");
		assert.deepEqual(
			{ async: headlessRecords[0]?.params.async, blocking: headlessRecords[0]?.params.blocking },
			{ async: false, blocking: true },
		);
		assert.deepEqual(headlessWatchKinds, ["background"], "headless launches must use the background watcher");
		assert.equal(
			headlessRecords[0]?.context.autoExit,
			undefined,
			"explicit auto-exit must not receive a second override",
		);
		assert.equal(detailsOf(result).status, "completed");
		assert.equal(result.terminate, undefined);

		resetSubagentState();
		const forcedAutoExitRecords: LaunchRecord[] = [];
		const forcedAutoExitTool = registerCoreTool(makeLaunchRuntime({ ...defs, autoExit: false }, forcedAutoExitRecords));
		await forcedAutoExitTool.execute(
			"headless-manual-call",
			{ agent: "ui-child", name: "ui-child", title: "Headless manual child", task: "Return the report" },
			undefined,
			undefined,
			{ ...context, hasUI: false },
		);
		assert.equal(
			forcedAutoExitRecords[0]?.context.autoExit,
			true,
			"a forced synchronous launch must give a non-auto-exit agent a bounded auto-exit override",
		);
	});

	void it("warns when a background launch ignores explicit auto-exit false", async () => {
		const records: LaunchRecord[] = [];
		const runtime = makeLaunchRuntime({ spawning: false, mode: "background", autoExit: false, async: true }, records);
		const tool = registerCoreTool(runtime);

		const result = await tool.execute(
			"background-call",
			{ agent: "background-worker", name: "background-worker", title: "Background worker", task: "Return the report" },
			undefined,
			undefined,
			toolContext({ hasUI: true, cwd: process.cwd(), model: parentModel, sessionManager: parentSessionManager() }),
		);

		assert.equal(records[0]?.kind, "background");
		assert.equal(records[0]?.params.async, true);
		assert.equal(records[0]?.context.autoExit, true);
		assert.match(
			result.content.find((block): block is TextContent => block.type === "text")?.text ?? "",
			/Warning: background launches always use auto-exit: true/,
		);
	});

	void it("routes a verified definition through its preflight seam instead of launching an ordinary child", async () => {
		const records: LaunchRecord[] = [];

		const runtime = makeLaunchRuntime(
			{
				spawning: false,
				mode: "background",
				llmAsVerifier: true,
				llmAsVerifierCriteria: "missing-criteria",
			},
			records,
		);

		const tool = registerCoreTool(runtime);

		await assert.rejects(
			() =>
				tool.execute(
					"verified-call",
					{ agent: "verified-child", name: "verified-child", title: "Verified child", task: "Verify this" },
					undefined,
					undefined,
					toolContext({ hasUI: false, cwd: process.cwd() }),
				),
			/llm-as-a-verifier-criteria.*matches no criteria file/,
		);
		assert.deepEqual(records, [], "verified launches must not fall through to an ordinary child path");
	});

	void it("returns a successful verified launch through the awaited public tool result", async () => {
		const { repo, parent, fakePi, captureDir } = setupVerifiedRunFixture();
		const artifactRoot = createTestDir();
		const agentDir = join(repo, ".pi", "agents");
		mkdirSync(join(agentDir, "verifiers"), { recursive: true });
		writeFileSync(
			join(agentDir, "verified-child.md"),
			"---\nname: verified-child\ndescription: Verified worker\nmode: background\n---\n\nWorker body.\n",
		);
		writeFileSync(
			join(agentDir, "verifiers", "default.md"),
			"---\nmodel: deepseek/deepseek-v4-flash\nenv: |\n  DEEPSEEK_API_KEY=test-verifier-key\n---\n",
		);
		gitRun(repo, "add", "-A");
		gitRun(repo, "commit", "-q", "-m", "verified agent");

		const saved = {
			piCommand: process.env.PI_SUBAGENT_PI_COMMAND,
			mockVerifier: process.env.PI_SUBAGENT_VF_MOCK_VERIFIER,
			markerMap: process.env.TEST_MARKER_MAP,
			captureDir: process.env.TEST_CAPTURE_DIR,
			artifactRoot: process.env.PI_SUBAGENT_CACHE_DIR,
		};

		process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
		process.env.PI_SUBAGENT_VF_MOCK_VERIFIER = JSON.stringify({ goodMarker: "VF-GOOD", midMarker: "VF-MID" });
		process.env.TEST_MARKER_MAP = JSON.stringify({ "1": "VF-GOOD", "2": "VF-MID" });
		process.env.TEST_CAPTURE_DIR = captureDir;
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		try {
			const records: LaunchRecord[] = [];

			const tool = registerCoreTool(
				makeLaunchRuntime(
					{
						spawning: false,
						mode: "background",
						llmAsVerifier: true,
						llmAsVerifierCandidates: 2,
					},
					records,
				),
			);

			const result = await tool.execute(
				"verified-call",
				{ agent: "verified-child", name: "verified-child", title: "Verified child", task: "Verify this" },
				undefined,
				undefined,
				toolContext({
					hasUI: false,
					cwd: repo,
					isProjectTrusted: trustProjectForTest(repo),
					sessionManager: parentSessionManager(join(parent, "parent-session.jsonl")),
				}),
			);

			assert.deepEqual(
				records,
				[],
				"the verified branch owns the launch rather than calling ordinary runtime launchers",
			);
			assert.equal(detailsOf(result).status, "completed");
			assert.equal(result.terminate, undefined);
			assert.match(textOf(result), /Final report for VF-(GOOD|MID)/);
			assert.equal(
				getLiveSlotCount(),
				0,
				"verified completion must release the pre-reserved candidate slots exactly once",
			);
		} finally {
			if (saved.piCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = saved.piCommand;

			if (saved.mockVerifier === undefined) delete process.env.PI_SUBAGENT_VF_MOCK_VERIFIER;
			else process.env.PI_SUBAGENT_VF_MOCK_VERIFIER = saved.mockVerifier;

			if (saved.markerMap === undefined) delete process.env.TEST_MARKER_MAP;
			else process.env.TEST_MARKER_MAP = saved.markerMap;

			if (saved.captureDir === undefined) delete process.env.TEST_CAPTURE_DIR;
			else process.env.TEST_CAPTURE_DIR = saved.captureDir;

			if (saved.artifactRoot === undefined) delete process.env.PI_SUBAGENT_CACHE_DIR;
			else process.env.PI_SUBAGENT_CACHE_DIR = saved.artifactRoot;
			await settleVerifiedSupervisors(artifactRoot);
			rmSync(artifactRoot, { recursive: true, force: true });
			rmSync(parent, { recursive: true, force: true });
		}
	});

	void it("wires await-all roster guidance only for a headless session", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		writeFileSync(
			join(configDir, "agents", "worker.md"),
			"---\nname: worker\ndescription: A roster worker\nmode: background\n---\n\nWorker body.",
		);

		const originalArgv = process.argv;
		process.argv = ["node", "pi"];

		try {
			const recorder = new ExtensionRecorder();
			subagentsExtension(recorder);
			const ctx = extensionContext({ cwd: dir, ui: recordingUi({ theme: rendererTheme() }) });

			recorder.emit({ type: "session_start", reason: "startup" }, ctx);

			const start: BeforeAgentStartEvent = {
				type: "before_agent_start",
				messageType: "user",
				prompt: "",
				systemPrompt: "",
				systemPromptOptions: {
					cwd: dir,
					selectedTools: [],
					hiddenTools: [],
					toolSnippets: {},
					toolGuidelines: {},
					promptGuidelines: [],
					appendSystemPrompt: "",
					sections: {},
					contextFiles: [],
					skills: [],
				},
			};

			await recorder.emitAndCollect(start, ctx);
			const content = start.systemPromptOptions.sections.subagents ?? "";

			assert.match(content, /\n {2}behavior: later_message, /);
			assert.match(content, /\n- later_message: /);
			assert.doesNotMatch(content, /In this session every launch waits/);
		} finally {
			process.argv = originalArgv;
		}
	});
});
