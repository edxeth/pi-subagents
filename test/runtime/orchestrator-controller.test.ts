import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadOrchestratorGlobalConfig, saveOrchestratorGlobalDefault } from "../../src/runtime/orchestrator-config.ts";
import {
	createOrchestratorController,
	type OrchestratorContext,
	type OrchestratorRuntimeAPI,
} from "../../src/runtime/orchestrator-controller.ts";
import {
	appendOrchestratorSessionState,
	buildOrchestratorSessionState,
	readOrchestratorSessionState,
} from "../../src/session/orchestrator-state.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	ExtensionRecorder,
	it,
	join,
	type RecordedEntryData,
} from "../support/index.ts";
import { beforeAgentStartEvent } from "../tools/extension-events.ts";

function createRuntime(activeTools: string[], session = SessionManager.inMemory(createTestDir())) {
	let currentTools = [...activeTools];

	const recorder = new ExtensionRecorder();

	// Replay recorded entries into the session so read-back assertions run
	// against the real custom-entry persistence path.
	recorder.appendEntry = (customType: string, data?: RecordedEntryData) => {
		assert.equal(customType, "pi-subagents:orchestrator");
		session.appendCustomEntry(customType, data);
	};

	const pi: OrchestratorRuntimeAPI = recorder;
	pi.getActiveTools = () => [...currentTools];
	pi.setActiveTools = (toolNames: string[]) => {
		currentTools = [...toolNames];
	};

	const ctx: OrchestratorContext = {
		hasPendingMessages: () => false,
		isIdle: () => true,
		sessionManager: session,
		ui: { notify() {} },
	};

	return { pi, session, ctx, getActiveTools: () => [...currentTools] };
}

void describe("orchestrator runtime persistence", () => {
	afterEach(() => {
		delete process.env.PI_CODING_AGENT_DIR;
	});

	void it("stores the global default beside the agent config and preserves unrelated properties", () => {
		const agentDir = createTestDir();
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const configPath = join(agentDir, "pi-subagents.json");
		writeFileSync(configPath, JSON.stringify({ theme: "dark", nested: { keep: true } }));

		const result = saveOrchestratorGlobalDefault(true);

		assert.equal(result.ok, true);
		assert.equal(existsSync(configPath), true);
		assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
			theme: "dark",
			nested: { keep: true },
			orchestratorDefault: true,
		});
		assert.deepEqual(loadOrchestratorGlobalConfig(), {
			path: configPath,
			savedDefault: true,
			source: "saved",
		});
	});

	void it("persists and restores the selected mode from the current session branch", () => {
		const session = SessionManager.inMemory(createTestDir());

		appendOrchestratorSessionState(session, true, ["read", "subagent"]);

		assert.deepEqual(readOrchestratorSessionState(session.getBranch()), {
			enabled: true,
			activeTools: ["read", "subagent"],
		});
		const lastEntry = session.getBranch().at(-1);
		assert.ok(lastEntry?.type === "custom");
		assert.equal(lastEntry.customType, "pi-subagents:orchestrator");
	});

	void it("resolves startup mode from the environment, narrows tools, and restores the active baseline", () => {
		const runtime = createRuntime(["read", "bash", "subagent", "subagent_kill", "subagent_resume"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1" },
		});

		controller.handleSessionStart(runtime.ctx);

		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent", "subagent_kill", "subagent_resume"]);
		assert.deepEqual(controller.getSnapshot(runtime.ctx).normalActiveTools, [
			"read",
			"bash",
			"subagent",
			"subagent_kill",
			"subagent_resume",
		]);

		const result = controller.setMode(false, runtime.ctx);
		assert.equal(result.ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["read", "bash", "subagent", "subagent_kill", "subagent_resume"]);
	});

	void it("keeps the normal tools when an extension activates a tool during orchestrator mode", () => {
		// The built-in MCP extension activates codemode from mcp.json at session
		// start, after this controller restricted the tools.
		for (const activateBeforePrompt of [true, false]) {
			const runtime = createRuntime(["read", "bash", "subagent", "subagent_kill", "subagent_resume"]);

			const controller = createOrchestratorController(runtime.pi, {
				agentDir: createTestDir(),
				environment: { PI_ORCHESTRATOR_MODE: "1" },
			});

			controller.handleSessionStart(runtime.ctx);
			assert.deepEqual(runtime.getActiveTools(), ["subagent", "subagent_kill", "subagent_resume"]);

			if (activateBeforePrompt) {
				runtime.pi.setActiveTools([...runtime.getActiveTools(), "codemode"]);
				controller.beforeAgentStart({ systemPromptOptions: beforeAgentStartEvent("Prompt.").systemPromptOptions });
				assert.deepEqual(runtime.getActiveTools(), ["subagent", "subagent_kill", "subagent_resume"]);
			} else {
				controller.beforeAgentStart({ systemPromptOptions: beforeAgentStartEvent("Prompt.").systemPromptOptions });
				runtime.pi.setActiveTools([...runtime.getActiveTools(), "codemode"]);
			}

			assert.equal(controller.setMode(false, runtime.ctx).ok, true);
			assert.deepEqual(
				runtime.getActiveTools(),
				["read", "bash", "subagent", "subagent_kill", "subagent_resume", "codemode"],
				`codemode activated ${activateBeforePrompt ? "before" : "after"} the prompt`,
			);
		}
	});

	void it("restores the persisted active baseline after a restart adds default tools", () => {
		const session = SessionManager.inMemory(createTestDir());
		const initial = createRuntime(["read", "subagent"], session);

		const initialController = createOrchestratorController(initial.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		initialController.handleSessionStart(initial.ctx);
		assert.equal(initialController.setMode(true, initial.ctx).ok, true);

		const restarted = createRuntime(["read", "bash", "edit", "write", "subagent"], session);

		const restartedController = createOrchestratorController(restarted.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		restartedController.handleSessionStart(restarted.ctx);

		assert.equal(restartedController.getSnapshot(restarted.ctx).currentMode, true);
		assert.deepEqual(restartedController.getSnapshot(restarted.ctx).normalActiveTools, ["read", "subagent"]);
		assert.equal(restartedController.setMode(false, restarted.ctx).ok, true);
		assert.deepEqual(restarted.getActiveTools(), ["read", "subagent"]);
	});

	void it("restores the previous tools when applying the mode change throws", () => {
		const runtime = createRuntime(["read", "bash", "subagent"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx);

		// The mode was persisted; only the live tool application fails.
		runtime.pi.setActiveTools = () => {
			throw new Error("tool apply exploded");
		};

		const result = controller.setMode(true, runtime.ctx);

		assert.equal(result.ok, false);
		assert.equal(result.reason, "persistence-error");
		assert.equal(result.error, "tool apply exploded");
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, false);
		assert.deepEqual(runtime.getActiveTools(), ["read", "bash", "subagent"]);
	});

	void it("rejects a config default that is not a boolean", () => {
		const agentDir = createTestDir();
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const configPath = join(agentDir, "pi-subagents.json");
		writeFileSync(configPath, JSON.stringify({ orchestratorDefault: "yes" }));

		const config = loadOrchestratorGlobalConfig();

		assert.equal(config.source, "error");
		assert.match(config.error ?? "", /orchestratorDefault must be a boolean/);
	});

	void it("rejects a config file that is not a JSON object", () => {
		const agentDir = createTestDir();
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeFileSync(join(agentDir, "pi-subagents.json"), '["not", "an", "object"]');

		const config = loadOrchestratorGlobalConfig();

		assert.equal(config.source, "error");
		assert.match(config.error ?? "", /expected a JSON object/);
	});

	void it("persists off/on/off transitions from the live normal tool snapshot", () => {
		const runtime = createRuntime(["read", "bash", "subagent"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx);

		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, false);
		assert.equal(controller.setMode(true, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent"]);
		assert.equal(controller.setMode(false, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["read", "bash", "subagent"]);
	});

	void it("applies env, saved, and branch precedence in that order", () => {
		const agentDir = createTestDir();
		assert.equal(saveOrchestratorGlobalDefault(true, agentDir).ok, true);

		const envOff = createRuntime(["read", "subagent"]);

		const envController = createOrchestratorController(envOff.pi, {
			agentDir,
			environment: { PI_ORCHESTRATOR_MODE: "0" },
		});

		envController.handleSessionStart(envOff.ctx);
		assert.equal(envController.getSnapshot(envOff.ctx).currentMode, false);

		const savedOn = createRuntime(["read", "subagent"]);

		const savedController = createOrchestratorController(savedOn.pi, {
			agentDir,
			environment: {},
		});

		savedController.handleSessionStart(savedOn.ctx);
		assert.equal(savedController.getSnapshot(savedOn.ctx).currentMode, true);

		const branchOn = createRuntime(["read", "subagent"]);
		appendOrchestratorSessionState(branchOn.session, true, ["read", "subagent"]);

		const branchController = createOrchestratorController(branchOn.pi, {
			agentDir,
			environment: { PI_ORCHESTRATOR_MODE: "0" },
		});

		branchController.handleSessionStart(branchOn.ctx);
		assert.equal(branchController.getSnapshot(branchOn.ctx).currentMode, true);
	});

	void it("does not restore a stale baseline when another extension already disabled a tool", () => {
		const runtime = createRuntime(["read"]);
		appendOrchestratorSessionState(runtime.session, false, ["read", "bash"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx);

		assert.deepEqual(controller.getSnapshot(runtime.ctx).normalActiveTools, ["read"]);
		assert.equal(controller.setMode(true, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), []);
		assert.equal(controller.setMode(false, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["read"]);
	});

	void it("restores branch state across tree navigation and session reload", () => {
		const runtime = createRuntime(["read", "bash", "subagent"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1" },
		});

		controller.handleSessionStart(runtime.ctx);
		const enabledEntry = runtime.session.getLeafId();
		assert.ok(enabledEntry);

		runtime.session.appendCustomEntry("pi-subagents:orchestrator", buildOrchestratorSessionState(false, ["read"]));
		runtime.session.branch(enabledEntry);
		controller.handleSessionTree(runtime.ctx);
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent"]);

		controller.handleSessionStart(runtime.ctx);
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent"]);
	});

	void it("blocks mode changes for busy parents and all orchestration changes in children", () => {
		const runtime = createRuntime(["read", "subagent"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
			getRunningSubagentCount: () => 1,
		});

		controller.handleSessionStart(runtime.ctx);
		assert.equal(controller.setMode(true, runtime.ctx).reason, "running-subagents");

		const child = createRuntime(["read", "subagent"]);

		const childController = createOrchestratorController(child.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1", PI_SUBAGENT_AGENT: "worker" },
		});

		childController.handleSessionStart(child.ctx);
		assert.equal(childController.getSnapshot(child.ctx).currentMode, false);
		assert.deepEqual(child.getActiveTools(), ["read", "subagent"]);
		assert.equal(childController.setMode(true, child.ctx).reason, "child-session");
		assert.equal(childController.saveGlobalDefault(true, child.ctx).reason, "child-session");
	});

	void it("rolls the runtime back when the branch state cannot be persisted", () => {
		const runtime = createRuntime(["read", "subagent"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx);
		assert.equal(controller.setMode(true, runtime.ctx).ok, true);

		const toolsWhileOn = runtime.getActiveTools();

		// Break branch persistence after the mode was stored once.
		runtime.pi.appendEntry = () => {
			throw new Error("disk full");
		};

		const result = controller.setMode(false, runtime.ctx);

		assert.equal(result.ok, false);
		assert.equal(result.reason, "persistence-error");
		assert.match(result.error ?? "", /disk full/);
		assert.equal(
			controller.getSnapshot(runtime.ctx).currentMode,
			true,
			"a mode the branch cannot represent must not go live",
		);
		assert.deepEqual(runtime.getActiveTools(), toolsWhileOn, "the restricted tool set must survive the rollback");
	});

	void it("refuses mode changes before a session is initialized", () => {
		const runtime = createRuntime(["read"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		const result = controller.setMode(true, runtime.ctx);

		assert.equal(result.ok, false);
		assert.equal(result.reason, "context-unavailable");
		assert.deepEqual(runtime.getActiveTools(), ["read"]);
	});

	void it("saves the global default through the controller and clears prior errors", () => {
		const agentDir = createTestDir();
		const runtime = createRuntime(["read"]);

		const controller = createOrchestratorController(runtime.pi, { agentDir, environment: {} });

		controller.handleSessionStart(runtime.ctx);

		const result = controller.saveGlobalDefault(true, runtime.ctx);

		assert.equal(result.ok, true);
		assert.equal(result.changed, true);
		assert.equal(controller.getSnapshot(runtime.ctx).savedGlobalDefault, true);
		assert.deepEqual(loadOrchestratorGlobalConfig(agentDir).savedDefault, true);

		const off = controller.saveGlobalDefault(false, runtime.ctx);

		assert.equal(off.ok, true);
		assert.equal(controller.getSnapshot(runtime.ctx).savedGlobalDefault, false);
	});

	void it("persists a dirty baseline when the parent session shuts down", () => {
		const runtime = createRuntime(["read", "subagent"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx);

		// An external actor widened the active tools while the mode was off;
		// the shutdown must snapshot the widened baseline for the next session.
		runtime.pi.getActiveTools = () => ["read", "subagent", "extra-tool"];

		const entriesBefore = runtime.session.getEntries().length;

		controller.handleSessionShutdown(runtime.ctx);

		const persisted = runtime.session
			.getEntries()
			.slice(entriesBefore)
			.some((entry) => JSON.stringify(entry).includes("extra-tool"));

		assert.equal(persisted, true, "the widened baseline must be persisted at shutdown");
	});

	void it("keeps the child session shutdown free of parent persistence", () => {
		const child = createRuntime(["read", "subagent"]);

		const controller = createOrchestratorController(child.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1", PI_SUBAGENT_AGENT: "worker" },
		});

		controller.handleSessionStart(child.ctx);

		const entriesBefore = child.session.getEntries().length;

		controller.handleSessionShutdown(child.ctx);

		assert.equal(
			child.session.getEntries().length,
			entriesBefore,
			"a child session must not gain orchestrator entries",
		);
	});

	void it("blocks disallowed calls and preserves appended system prompt text", () => {
		const runtime = createRuntime(["read", "subagent"]);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1" },
		});

		controller.handleSessionStart(runtime.ctx);

		const result = controller.beforeAgentStart({
			// Pi >=0.87 normalized every systemPromptOptions field before the event
			// fires, so the fixture must carry the full normalized shape.
			systemPromptOptions: {
				cwd: "/tmp",
				selectedTools: ["read", "subagent"],
				toolSnippets: {},
				toolGuidelines: {},
				promptGuidelines: [],
				appendSystemPrompt: "keep this",
				sections: {},
				contextFiles: [],
				skills: [],
			},
		});

		assert.ok(result);
		assert.match(result.systemPrompt, /keep this$/);
		assert.equal(controller.handleToolCall({ toolName: "bash" })?.block, true);
		assert.equal(controller.handleToolCall({ toolName: "subagent" }), undefined);
	});

	void it("falls back safely for malformed config and write failures", () => {
		const agentDir = createTestDir();
		writeFileSync(join(agentDir, "pi-subagents.json"), "not json");
		const notices: string[] = [];
		const runtime = createRuntime(["read"]);
		runtime.ctx.ui.notify = (message) => notices.push(message);

		const controller = createOrchestratorController(runtime.pi, {
			agentDir,
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx);
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, false);
		assert.ok(controller.getSnapshot(runtime.ctx).globalConfigError);
		assert.equal(notices.length, 1);

		const fileAgentDir = join(createTestDir(), "not-a-directory");
		writeFileSync(fileAgentDir, "file");

		// environment: {} keeps the host's PI_SUBAGENT_* values from turning
		// this controller into a child session, which would refuse for the
		// wrong reason and mask the write failure under test.
		const writeController = createOrchestratorController(runtime.pi, {
			agentDir: fileAgentDir,
			environment: {},
		});

		const failedSave = writeController.saveGlobalDefault(true);

		assert.equal(failedSave.ok, false);
		assert.equal(failedSave.reason, "persistence-error");
		assert.ok(failedSave.error, "the failure must carry the underlying write error");
	});

	void it("does not accept mode aliases from the new session metadata format", () => {
		const session = SessionManager.inMemory(createTestDir());
		session.appendCustomEntry("pi-subagents:orchestrator", {
			version: 1,
			mode: "on",
		});
		assert.equal(readOrchestratorSessionState(session.getBranch()), undefined);
	});
});
