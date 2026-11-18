import { existsSync, readdirSync, rmSync } from "node:fs";
import type { Model, TextContent } from "@earendil-works/pi-ai";
import { type BeforeAgentStartEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { shouldUseBackgroundLaunch } from "../../src/launch/policy.ts";
import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { getLiveSlotCount } from "../../src/runtime/spawn-width.ts";
import { isTerminalRunState, readVerifiedRunManifest } from "../../src/vf/run/types.ts";
import { isPidAlive } from "../../src/runtime/pid-liveness.ts";
import { markInitialPromptLaunchComplete } from "../../src/tools/startup-invocation.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/tools/subagent-tools.ts";
import { applySynchronousLaunchPolicy, getBackgroundAutoExitWarning } from "../../src/tools/policy.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../../src/types.ts";
import { detailsOf, textOf } from "./report-details.ts";
import {
	assert,
	afterEach,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	sleep,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";
import { extensionContext, recordingUi, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder, type RecordedTool } from "../support/extension-recorder.ts";
import {
	getLaunchedSubagentResultForTest,
	resetSubagentStateForTest,
	setRunningSubagentForTest,
	subagentsExtension,
} from "../support/project.ts";
import { rendererTheme } from "../support/theme.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { gitRun, setupVerifiedRunFixture } from "../support/verified-runs.ts";

isolateAmbientSpawnGrant();

/** An in-memory parent session bound to an explicit session file path. */
function parentSessionManager(file = "/tmp/parent.jsonl"): SessionManager {
	const manager = SessionManager.inMemory();
	manager.setSessionFile(file);

	return manager;
}

/** A real model value for the parent's `ctx.model`; only provider and id are read for launch context. */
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

function makeRunning(params: SubagentParamsInput, mode: "background" | "interactive"): RunningSubagent {
	return {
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
}

function makeLaunchRuntime(
	defs: AgentDefaults,
	records: LaunchRecord[],
	watchKinds: Array<"background" | "interactive"> = [],
): SubagentToolRuntime {
	const launch = async (
		params: SubagentParamsInput,
		context: { autoExit?: boolean; parentModelRef?: string; parentThinking?: string },
		kind: "background" | "interactive",
	): Promise<RunningSubagent> => {
		records.push({ kind, params: { ...params }, context });
		const running = makeRunning(params, kind);
		setRunningSubagentForTest(running);

		return running;
	};

	const watch = async (running: RunningSubagent, kind: "background" | "interactive"): Promise<SubagentResult> => {
		watchKinds.push(kind);

		return {
			name: running.name,
			task: running.task,
			summary: `${kind} result`,
			summarySource: "subagent",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 1,
		};
	};

	return {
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
		getLaunchedSubagentResult: (running, signal) => getLaunchedSubagentResultForTest(running, signal),
		stopRunningSubagent: async () => {},
	};
}

/** The longest a verified-run supervisor started by a test may outlive that test's assertions. */
const SUPERVISOR_EXIT_BOUND_MS = 20_000;

/**
 * Leaves no detached verified-run supervisor behind. A passing run awaits its supervisor, but a
 * failing assertion returns while the supervisor is still finishing; waiting for its exit (and
 * stopping one that does not exit within the bound) keeps a failure from leaking a process.
 */
async function settleVerifiedSupervisors(artifactRoot: string): Promise<void> {
	const runDirs: string[] = [];

	for (const project of readdirSync(artifactRoot)) {
		const runsDir = join(artifactRoot, project, "vf-runs");

		if (existsSync(runsDir)) runDirs.push(...readdirSync(runsDir).map((run) => join(runsDir, run)));
	}

	const deadline = Date.now() + SUPERVISOR_EXIT_BOUND_MS;

	for (const runDir of runDirs) {
		// A run still provisioning has no supervisor yet; it spawns one on its own,
		// so wait for the run to settle and its supervisor to exit.
		let manifest = readVerifiedRunManifest(runDir);

		while (Date.now() < deadline && !(isTerminalRunState(manifest.state) && !isPidAlive(manifest.lease?.pid))) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Poll: each manifest read follows the previous sleep.
			await sleep(50);
			manifest = readVerifiedRunManifest(runDir);
		}

		const pid = manifest.lease?.pid;

		if (pid && isPidAlive(pid)) process.kill(pid, "SIGKILL");
	}
}

/** Run inside herdr-core terminal t1, with the herdr-core binary on PATH only when `available`. */
async function withFakeHerdrCore<T>(available: boolean, run: () => Promise<T>): Promise<T> {
	const dir = createTestDir();

	if (available) writeExecutable(dir, "herdr-core", "#!/bin/sh\nexit 0\n");
	const savedPath = process.env.PATH;
	const savedTerminal = process.env.HC_TERMINAL_ID;
	process.env.PATH = available ? `${dir}:${savedPath ?? ""}` : dir;
	process.env.HC_TERMINAL_ID = "t1";

	try {
		return await run();
	} finally {
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;

		if (savedTerminal === undefined) delete process.env.HC_TERMINAL_ID;
		else process.env.HC_TERMINAL_ID = savedTerminal;
	}
}

function registerCoreTool(runtime: SubagentToolRuntime): RecordedTool {
	const recorder = new ExtensionRecorder();
	registerSubagentCoreTools(recorder, () => true, runtime);
	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return tool;
}

void describe("coordinator-turn launch hardening", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("separates explicit background, verifier, UI, and mux launch causes", async () => {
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
		await withFakeHerdrCore(false, async () => {
			assert.equal(shouldUseBackgroundLaunch({}, { mode: "interactive" }, true), true);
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

	void it("selects interactive and fallback background launch paths and preserves launch context", async () => {
		// The startup prompt has ended, so a UI session with an interactive agent
		// must retain the pane path instead of being forced into a background run.
		markInitialPromptLaunchComplete();
		const defs: AgentDefaults = { spawning: false, mode: "interactive", async: true };
		const records: LaunchRecord[] = [];
		const watchKinds: Array<"background" | "interactive"> = [];
		const runtime = makeLaunchRuntime(defs, records, watchKinds);
		const tool = registerCoreTool(runtime);

		const context = toolContext({
			hasUI: true,
			cwd: process.cwd(),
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
		// The recorder negotiates "off"; the assertion proves the parent level is captured, not a specific value.
		assert.equal(records[0]?.context.parentThinking, "off");
		assert.equal(records[0]?.context.autoExit, undefined);

		resetSubagentStateForTest();
		const unavailableRecords: LaunchRecord[] = [];
		const unavailableWatchKinds: Array<"background" | "interactive"> = [];
		const unavailableTool = registerCoreTool(makeLaunchRuntime(defs, unavailableRecords, unavailableWatchKinds));
		await withFakeHerdrCore(false, async () => {
			const result = await unavailableTool.execute(
				"fallback-call",
				{ agent: "ui-child", name: "ui-child", title: "Fallback child", task: "Use the background fallback" },
				undefined,
				undefined,
				context,
			);

			assert.equal(detailsOf(result).status, "started");
		});
		assert.equal(unavailableRecords[0]?.kind, "background");
		assert.deepEqual(unavailableWatchKinds, ["background"], "mux fallback launches must use the background watcher");

		resetSubagentStateForTest();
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

		resetSubagentStateForTest();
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
			artifactRoot: process.env.PI_ARTIFACT_PROJECT_ROOT,
		};

		process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
		process.env.PI_SUBAGENT_VF_MOCK_VERIFIER = JSON.stringify({ goodMarker: "VF-GOOD", midMarker: "VF-MID" });
		process.env.TEST_MARKER_MAP = JSON.stringify({ "1": "VF-GOOD", "2": "VF-MID" });
		// The fake candidates write argv captures into TEST_CAPTURE_DIR. It is
		// not a tracked key, so another suite can leak a stale value pointing
		// at a deleted directory; point it at this test's own fixture.
		process.env.TEST_CAPTURE_DIR = captureDir;
		process.env.PI_ARTIFACT_PROJECT_ROOT = artifactRoot;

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

			if (saved.artifactRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
			else process.env.PI_ARTIFACT_PROJECT_ROOT = saved.artifactRoot;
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

			// Every handler answers; the guidance is the message whichever handler attached it.
			const message = (await recorder.emitAndCollect(start, ctx)).find((result) => result?.message)?.message;

			assert.ok(message);

			// The roster guidance is plain text by contract; join defensively so block content cannot pass silently.
			const content = Array.isArray(message.content)
				? message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
				: message.content;

			assert.match(content, /tool_return: later_message/);
			assert.match(content, /tool_return=later_message/);
			assert.doesNotMatch(content, /In this session every launch waits/);
		} finally {
			process.argv = originalArgv;
		}
	});
});
