import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { SessionManager, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadOrchestratorDefaults, saveOrchestratorDefault } from "../orchestrator-config.ts";
import {
	createOrchestratorController,
	type OrchestratorContext,
	type OrchestratorRuntimeAPI,
} from "../orchestrator-controller.ts";
import {
	chooseOrchestratorBaseline,
	deriveNormalToolsOnDisable,
	resolveDesiredOrchestratorTools,
} from "../orchestrator-policy.ts";
import { appendOrchestratorSessionState, readOrchestratorSessionState } from "../orchestrator-state.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { ExtensionRecorder, type RecordedEntryData } from "../../../test/support/extension-recorder.ts";
import { beforeAgentStartEvent } from "../../../test/support/extension-events.ts";
import { resetSubagentState, setRunningSubagent } from "../../../test/support/running-subagents.ts";
import type { RunningSubagent } from "../../types.ts";

function createRuntime(
	activeTools: string[],
	session = SessionManager.inMemory(createTestDir()),
	registeredTools: readonly string[] = activeTools,
) {
	let currentTools = [...activeTools];
	let appendFailure: string | undefined;

	const recorder = new ExtensionRecorder();

	recorder.appendEntry = (customType: string, data?: RecordedEntryData) => {
		if (appendFailure !== undefined) throw new Error(appendFailure);
		assert.equal(customType, "pi-subagents:orchestrator");
		session.appendCustomEntry(customType, data);
	};

	const pi: OrchestratorRuntimeAPI = recorder;
	pi.getActiveTools = () => [...currentTools];
	pi.setActiveTools = (toolNames: string[]) => {
		currentTools = toolNames.filter((name) => registeredTools.includes(name));
	};

	pi.getAllTools = () => registeredTools.map((name) => registeredTool(name));

	const ctx: OrchestratorContext = {
		hasPendingMessages: () => false,
		isIdle: () => true,
		sessionManager: session,
		ui: { notify() {} },
	};

	return {
		pi,
		session,
		ctx,
		getActiveTools: () => [...currentTools],
		failAppends: (message: string | undefined) => {
			appendFailure = message;
		},
	};
}

interface ControllerProcess {
	agentDir: string;
	environment: { PI_ORCHESTRATOR_MODE?: string; PI_SUBAGENT_AGENT?: string };
}

// WARNING: the controller reads the process environment again at each session start and save, so a test starts each controller before it creates the next one; env.ts restores these variables after each test.
function controllerIn(pi: OrchestratorRuntimeAPI, { agentDir, environment }: ControllerProcess) {
	process.env.PI_CODING_AGENT_DIR = agentDir;

	for (const name of ["PI_ORCHESTRATOR_MODE", "PI_SUBAGENT_AGENT"] as const) {
		const value = environment[name];

		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}

	return createOrchestratorController(pi);
}

const RUNNING_CHILD: RunningSubagent = {
	id: "running-child",
	name: "running-child",
	task: "work",
	mode: "background",
	executionState: "running",
	deliveryState: "detached",
	parentClosePolicy: "terminate",
	startTime: 0,
	sessionFile: "/tmp/running-child.jsonl",
};

function registeredTool(name: string) {
	const toolInfo: ToolInfo = {
		name,
		description: name,
		parameters: Type.Object({}),
		promptGuidelines: undefined,
		exposure: "direct",
		sourceInfo: { path: "test", source: "test", scope: "temporary", origin: "top-level" },
	};

	return toolInfo;
}

void describe("orchestrator runtime persistence", () => {
	void it("stores the global default beside the agent config and preserves unrelated properties", () => {
		const agentDir = createTestDir();
		const configPath = join(agentDir, "pi-subagents.json");
		writeFileSync(configPath, JSON.stringify({ theme: "dark", nested: { keep: true } }));

		const result = saveOrchestratorDefault(true, agentDir);

		assert.equal(result.ok, true);
		assert.equal(existsSync(configPath), true);
		assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
			theme: "dark",
			nested: { keep: true },
			orchestratorDefault: true,
		});
		assert.deepEqual(loadOrchestratorDefaults(agentDir), { saved: true, effective: true, source: "file" });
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

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1" },
		});

		controller.handleSessionStart(runtime.ctx, "startup");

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
		for (const activateBeforePrompt of [true, false]) {
			const initialTools = ["read", "bash", "subagent", "subagent_kill", "subagent_resume"];
			const runtime = createRuntime(initialTools, undefined, [...initialTools, "codemode"]);

			const controller = controllerIn(runtime.pi, {
				agentDir: createTestDir(),
				environment: { PI_ORCHESTRATOR_MODE: "1" },
			});

			controller.handleSessionStart(runtime.ctx, "startup");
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

	void it("keeps the normal tools when a reload starts a new controller during orchestrator mode", () => {
		const runtime = createRuntime(["read", "bash", "subagent", "subagent_kill", "subagent_resume"]);
		const options = { agentDir: createTestDir(), environment: { PI_ORCHESTRATOR_MODE: "1" } };

		controllerIn(runtime.pi, options).handleSessionStart(runtime.ctx, "startup");
		assert.deepEqual(runtime.getActiveTools(), ["subagent", "subagent_kill", "subagent_resume"]);

		const reloaded = controllerIn(runtime.pi, options);
		reloaded.handleSessionStart(runtime.ctx, "reload");
		assert.equal(reloaded.getSnapshot(runtime.ctx).currentMode, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent", "subagent_kill", "subagent_resume"]);

		assert.equal(reloaded.setMode(false, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["read", "bash", "subagent", "subagent_kill", "subagent_resume"]);
	});

	void it("does not restore unregistered tools when a restricted startup resumes orchestrator mode", () => {
		const session = SessionManager.inMemory(createTestDir());
		appendOrchestratorSessionState(session, true, ["read", "bash", "subagent"]);
		const runtime = createRuntime(["subagent"], session);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, true);
		assert.deepEqual(controller.getSnapshot(runtime.ctx).normalActiveTools, ["subagent"]);
	});

	void it("restores the persisted active baseline after a restart adds default tools", () => {
		const session = SessionManager.inMemory(createTestDir());
		const initial = createRuntime(["read", "subagent"], session);

		const initialController = controllerIn(initial.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		initialController.handleSessionStart(initial.ctx, "startup");
		assert.equal(initialController.setMode(true, initial.ctx).ok, true);

		const restarted = createRuntime(["read", "bash", "edit", "write", "subagent"], session);

		const restartedController = controllerIn(restarted.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		restartedController.handleSessionStart(restarted.ctx, "startup");

		assert.equal(restartedController.getSnapshot(restarted.ctx).currentMode, true);
		assert.deepEqual(restartedController.getSnapshot(restarted.ctx).normalActiveTools, ["read", "subagent"]);
		assert.equal(restartedController.setMode(false, restarted.ctx).ok, true);
		assert.deepEqual(restarted.getActiveTools(), ["read", "subagent"]);
	});

	void it("restores the previous tools when applying the mode change throws", () => {
		const runtime = createRuntime(["read", "bash", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");

		runtime.pi.setActiveTools = () => {
			throw new Error("tool apply exploded");
		};

		const result = controller.setMode(true, runtime.ctx);

		assert.equal(result.ok, false);
		assert.equal(result.error, "tool apply exploded");
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, false);
		assert.deepEqual(runtime.getActiveTools(), ["read", "bash", "subagent"]);
	});

	void it("rejects a config default that is not a boolean", () => {
		const agentDir = createTestDir();
		const configPath = join(agentDir, "pi-subagents.json");
		writeFileSync(configPath, JSON.stringify({ orchestratorDefault: "yes" }));

		const defaults = loadOrchestratorDefaults(agentDir);

		assert.equal(defaults.effective, false);
		assert.match(defaults.fileError ?? "", /orchestratorDefault must be a boolean/);
	});

	void it("rejects a config file that is not a JSON object", () => {
		const agentDir = createTestDir();
		writeFileSync(join(agentDir, "pi-subagents.json"), '["not", "an", "object"]');

		const defaults = loadOrchestratorDefaults(agentDir);

		assert.equal(defaults.effective, false);
		assert.match(defaults.fileError ?? "", /expected a JSON object/);
	});

	void it("persists off/on/off transitions from the live normal tool snapshot", () => {
		const runtime = createRuntime(["read", "bash", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");

		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, false);
		assert.equal(controller.setMode(true, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent"]);
		assert.equal(controller.setMode(false, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["read", "bash", "subagent"]);
	});

	void it("applies env, saved, and branch precedence in that order", () => {
		const agentDir = createTestDir();
		assert.equal(saveOrchestratorDefault(true, agentDir).ok, true);

		const envOff = createRuntime(["read", "subagent"]);

		const envController = controllerIn(envOff.pi, {
			agentDir,
			environment: { PI_ORCHESTRATOR_MODE: "0" },
		});

		envController.handleSessionStart(envOff.ctx, "startup");
		assert.equal(envController.getSnapshot(envOff.ctx).currentMode, false);

		const savedOn = createRuntime(["read", "subagent"]);

		const savedController = controllerIn(savedOn.pi, {
			agentDir,
			environment: {},
		});

		savedController.handleSessionStart(savedOn.ctx, "startup");
		assert.equal(savedController.getSnapshot(savedOn.ctx).currentMode, true);

		const branchOn = createRuntime(["read", "subagent"]);
		appendOrchestratorSessionState(branchOn.session, true, ["read", "subagent"]);

		const branchController = controllerIn(branchOn.pi, {
			agentDir,
			environment: { PI_ORCHESTRATOR_MODE: "0" },
		});

		branchController.handleSessionStart(branchOn.ctx, "startup");
		assert.equal(branchController.getSnapshot(branchOn.ctx).currentMode, true);
	});

	void it("does not restore a stale baseline when another extension already disabled a tool", () => {
		const runtime = createRuntime(["read"]);
		appendOrchestratorSessionState(runtime.session, false, ["read", "bash"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");

		assert.deepEqual(controller.getSnapshot(runtime.ctx).normalActiveTools, ["read"]);
		assert.equal(controller.setMode(true, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), []);
		assert.equal(controller.setMode(false, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["read"]);
	});

	void it("keeps the tools Pi restored when a reopen with the mode off follows one that lacked a tool", () => {
		const session = SessionManager.inMemory(createTestDir());
		const options = { agentDir: createTestDir(), environment: {} };

		const opens = [
			["read", "mcp_search", "subagent"],
			["read", "subagent"],
			["read", "mcp_search", "subagent"],
		];

		for (const tools of opens) {
			const runtime = createRuntime(tools, session);
			const controller = controllerIn(runtime.pi, options);

			controller.handleSessionStart(runtime.ctx, "startup");
			assert.equal(controller.getSnapshot(runtime.ctx).currentMode, false);
			assert.deepEqual(runtime.getActiveTools(), tools, `reopened with ${tools.join(", ")}`);
			assert.deepEqual(controller.getSnapshot(runtime.ctx).normalActiveTools, tools);
			controller.handleSessionShutdown();
		}

		assert.deepEqual(readOrchestratorSessionState(session.getBranch()), {
			enabled: false,
			activeTools: ["read", "mcp_search", "subagent"],
		});
	});

	void it("restores branch state across tree navigation and session reload", () => {
		const runtime = createRuntime(["read", "bash", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1" },
		});

		controller.handleSessionStart(runtime.ctx, "startup");
		const enabledEntry = runtime.session.getLeafId();
		assert.ok(enabledEntry);

		appendOrchestratorSessionState(runtime.session, false, ["read"]);
		runtime.session.branch(enabledEntry);
		controller.handleSessionTree(runtime.ctx);
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent"]);

		controller.handleSessionStart(runtime.ctx, "startup");
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent"]);
	});

	void it("blocks mode changes for busy parents and all orchestration changes in children", (t) => {
		t.after(resetSubagentState);
		const runtime = createRuntime(["read", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");
		setRunningSubagent(RUNNING_CHILD);
		assert.equal(controller.getSnapshot(runtime.ctx).blockedReason, "running-subagents");
		assert.match(controller.setMode(true, runtime.ctx).error ?? "", /children are running/);
		assert.equal(controller.isEnabled(), false);

		const child = createRuntime(["read", "subagent"]);

		const childController = controllerIn(child.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1", PI_SUBAGENT_AGENT: "worker" },
		});

		childController.handleSessionStart(child.ctx, "startup");
		assert.equal(childController.getSnapshot(child.ctx).currentMode, false);
		assert.deepEqual(child.getActiveTools(), ["read", "subagent"]);
		assert.equal(childController.getSnapshot(child.ctx).blockedReason, "child-session");
		assert.match(childController.setMode(true, child.ctx).error ?? "", /this is a child session/);
		assert.match(childController.saveGlobalDefault(true, child.ctx).error ?? "", /this is a child session/);
	});

	void it("rolls the runtime back when the branch state cannot be persisted", () => {
		const runtime = createRuntime(["read", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");
		assert.equal(controller.setMode(true, runtime.ctx).ok, true);

		const toolsWhileOn = runtime.getActiveTools();

		runtime.pi.appendEntry = () => {
			throw new Error("disk full");
		};

		const result = controller.setMode(false, runtime.ctx);

		assert.equal(result.ok, false);
		assert.match(result.error ?? "", /disk full/);
		assert.equal(
			controller.getSnapshot(runtime.ctx).currentMode,
			true,
			"a mode the branch cannot represent must not go live",
		);
		assert.deepEqual(runtime.getActiveTools(), toolsWhileOn, "the restricted tool set must survive the rollback");
	});

	void it("keeps the live tools and reports the error when a session start cannot persist its branch state", () => {
		const runtime = createRuntime(["read", "bash", "subagent"]);
		const notifications: Array<{ message: string; type: string | undefined }> = [];

		const ctx = {
			...runtime.ctx,
			ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) },
		};

		runtime.pi.appendEntry = () => {
			throw new Error("disk full");
		};

		const controller = controllerIn(runtime.pi, { agentDir: createTestDir(), environment: {} });

		controller.handleSessionStart(ctx, "startup");

		assert.equal(notifications.length, 1);
		assert.equal(notifications[0]?.type, "error");
		assert.match(notifications[0]?.message ?? "", /Could not persist orchestrator session state: disk full/);

		const snapshot = controller.getSnapshot(ctx);

		assert.equal(snapshot.currentMode, false);
		assert.deepEqual(runtime.getActiveTools(), ["read", "bash", "subagent"]);
		assert.deepEqual(snapshot.normalActiveTools, ["read", "bash", "subagent"]);
		assert.match(snapshot.persistenceError ?? "", /disk full/);
	});

	void it("keeps the normal baseline when navigating to a branch whose state cannot be persisted during orchestrator mode", () => {
		const initialTools = ["read", "bash", "subagent"];
		const runtime = createRuntime(initialTools);
		const controller = controllerIn(runtime.pi, { agentDir: createTestDir(), environment: {} });

		controller.handleSessionStart(runtime.ctx, "startup");
		assert.equal(controller.setMode(true, runtime.ctx).ok, true);
		assert.deepEqual(runtime.getActiveTools(), ["subagent"]);

		runtime.failAppends("disk full");

		const emptyBranch = { ...runtime.ctx, sessionManager: SessionManager.inMemory(createTestDir()) };

		controller.handleSessionTree(emptyBranch);

		const snapshot = controller.getSnapshot(emptyBranch);

		assert.equal(snapshot.currentMode, true, "the mode stays as the live runtime applied it");
		assert.deepEqual(snapshot.normalActiveTools, initialTools, "the restricted set must not become the baseline");
		assert.deepEqual(runtime.getActiveTools(), ["subagent"]);

		runtime.failAppends(undefined);
		assert.equal(controller.setMode(false, emptyBranch).ok, true);
		assert.deepEqual(runtime.getActiveTools(), initialTools, "leaving the mode restores the original baseline");
	});

	void it("starts with the mode off and the live tools as baseline when applying the saved mode throws", () => {
		const runtime = createRuntime(["read", "bash", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1" },
		});

		runtime.pi.setActiveTools = () => {
			throw new Error("tool apply exploded");
		};

		controller.handleSessionStart(runtime.ctx, "startup");

		const snapshot = controller.getSnapshot(runtime.ctx);

		assert.equal(snapshot.currentMode, false);
		assert.deepEqual(snapshot.normalActiveTools, ["read", "bash", "subagent"]);
		assert.equal(snapshot.persistenceError, "tool apply exploded");
	});

	void it("refuses mode changes before a session is initialized", () => {
		const runtime = createRuntime(["read"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		const result = controller.setMode(true, runtime.ctx);

		assert.equal(result.ok, false);
		assert.equal(controller.getSnapshot(runtime.ctx).blockedReason, "context-unavailable");
		assert.deepEqual(runtime.getActiveTools(), ["read"]);
	});

	void it("saves the global default through the controller and clears prior errors", () => {
		const agentDir = createTestDir();
		const runtime = createRuntime(["read"]);

		const controller = controllerIn(runtime.pi, { agentDir, environment: {} });

		controller.handleSessionStart(runtime.ctx, "startup");

		const result = controller.saveGlobalDefault(true, runtime.ctx);

		assert.equal(result.ok, true);
		assert.equal(controller.getSnapshot(runtime.ctx).savedGlobalDefault, true);
		assert.deepEqual(loadOrchestratorDefaults(agentDir).saved, true);

		const off = controller.saveGlobalDefault(false, runtime.ctx);

		assert.equal(off.ok, true);
		assert.equal(controller.getSnapshot(runtime.ctx).savedGlobalDefault, false);
	});

	void it("persists a dirty baseline when the parent session shuts down", () => {
		const runtime = createRuntime(["read", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");

		runtime.pi.getActiveTools = () => ["read", "subagent", "extra-tool"];

		const entriesBefore = runtime.session.getEntries().length;

		controller.handleSessionShutdown();

		const persisted = runtime.session
			.getEntries()
			.slice(entriesBefore)
			.some((entry) => JSON.stringify(entry).includes("extra-tool"));

		assert.equal(persisted, true, "the widened baseline must be persisted at shutdown");
	});

	void it("writes nothing at shutdown when the baseline has not changed since it was stored", () => {
		const runtime = createRuntime(["read", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");
		const entriesBefore = runtime.session.getEntries().length;

		controller.handleSessionShutdown();

		assert.equal(runtime.session.getEntries().length, entriesBefore, "an unchanged baseline needs no new entry");
	});

	void it("persists a baseline widened during orchestrator mode when the parent session shuts down", () => {
		const initialTools = ["read", "bash", "subagent", "subagent_kill", "subagent_resume"];
		const runtime = createRuntime(initialTools, undefined, [...initialTools, "codemode"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1" },
		});

		controller.handleSessionStart(runtime.ctx, "startup");
		runtime.pi.setActiveTools([...runtime.getActiveTools(), "codemode"]);
		controller.beforeAgentStart({ systemPromptOptions: beforeAgentStartEvent("Prompt.").systemPromptOptions });
		const entriesBefore = runtime.session.getEntries().length;

		controller.handleSessionShutdown();

		const written = runtime.session.getEntries().slice(entriesBefore);
		assert.equal(written.length, 1, "the widened normal baseline must be stored for the next session");
		assert.ok(JSON.stringify(written[0]).includes("codemode"));
	});

	void it("keeps the child session shutdown free of parent persistence", () => {
		const child = createRuntime(["read", "subagent"]);

		const controller = controllerIn(child.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1", PI_SUBAGENT_AGENT: "worker" },
		});

		controller.handleSessionStart(child.ctx, "startup");

		const entriesBefore = child.session.getEntries().length;

		controller.handleSessionShutdown();

		assert.equal(
			child.session.getEntries().length,
			entriesBefore,
			"a child session must not gain orchestrator entries",
		);
	});

	void it("blocks disallowed calls and preserves appended system prompt text", () => {
		const runtime = createRuntime(["read", "subagent"]);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: { PI_ORCHESTRATOR_MODE: "1" },
		});

		controller.handleSessionStart(runtime.ctx, "startup");

		const result = controller.beforeAgentStart({
			systemPromptOptions: {
				cwd: "/tmp",
				selectedTools: ["read", "subagent"],
				hiddenTools: [],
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

		const controller = controllerIn(runtime.pi, {
			agentDir,
			environment: {},
		});

		controller.handleSessionStart(runtime.ctx, "startup");
		assert.equal(controller.getSnapshot(runtime.ctx).currentMode, false);
		assert.ok(controller.getSnapshot(runtime.ctx).globalConfigError, "the overlay can still show the problem");
		assert.deepEqual(notices, [], "a bad pi-subagents.json shows no notice");

		const envNotices: string[] = [];
		const envRuntime = createRuntime(["read"]);
		envRuntime.ctx.ui.notify = (message) => envNotices.push(message);
		controllerIn(envRuntime.pi, {
			agentDir,
			environment: { PI_ORCHESTRATOR_MODE: "yes" },
		}).handleSessionStart(envRuntime.ctx, "startup");
		assert.equal(envNotices.length, 1, "a bad PI_ORCHESTRATOR_MODE is still said");
		assert.match(envNotices[0] ?? "", /PI_ORCHESTRATOR_MODE must be "1" or "0"/);

		const fileAgentDir = join(createTestDir(), "not-a-directory");
		writeFileSync(fileAgentDir, "file");

		const writeController = controllerIn(runtime.pi, {
			agentDir: fileAgentDir,
			environment: {},
		});

		const failedSave = writeController.saveGlobalDefault(true, runtime.ctx);

		assert.equal(failedSave.ok, false);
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

	void it("does not rewrite a branch record that already matches the resolved state", () => {
		const session = SessionManager.inMemory(createTestDir());
		appendOrchestratorSessionState(session, false, ["read", "subagent"]);
		const runtime = createRuntime(["read", "subagent"], session);

		const controller = controllerIn(runtime.pi, {
			agentDir: createTestDir(),
			environment: {},
		});

		const entriesBefore = session.getEntries().length;

		controller.handleSessionStart(runtime.ctx, "startup");

		assert.equal(session.getEntries().length, entriesBefore, "a matching record needs no new entry");
	});
});

const ALL_ORCHESTRATOR_TOOLS = ["read", "bash", "subagent", "subagent_kill", "subagent_resume"];

void describe("orchestrator tool policy", () => {
	void it("reads a live set as controller-restricted only after the mode was on and nothing else was added", () => {
		const baselineInput = {
			persisted: undefined,
			currentTools: ["subagent"],
			previousNormalTools: ALL_ORCHESTRATOR_TOOLS,
			freshRuntime: false,
			registeredTools: ALL_ORCHESTRATOR_TOOLS,
			sessionStartReason: "startup",
		} as const;

		assert.deepEqual(
			chooseOrchestratorBaseline({ ...baselineInput, previousMode: true }),
			ALL_ORCHESTRATOR_TOOLS,
			"the restricted set is not the user's baseline",
		);

		assert.deepEqual(
			chooseOrchestratorBaseline({ ...baselineInput, previousMode: false }),
			["subagent"],
			"with the mode off, the live set is the baseline",
		);

		assert.deepEqual(
			chooseOrchestratorBaseline({
				...baselineInput,
				previousMode: true,
				currentTools: ["read", "subagent"],
				previousNormalTools: ["bash"],
			}),
			["read", "subagent"],
			"a tool outside the orchestrator set means the user changed the live set",
		);
	});

	void it("enabling the mode keeps the live set unless the mode itself restricted it", () => {
		assert.deepEqual(
			resolveDesiredOrchestratorTools(true, true, ["subagent"], ["subagent", "subagent_kill", "read"]),
			["subagent", "subagent_kill"],
			"a set the previous mode restricted comes back from the baseline",
		);

		assert.deepEqual(
			resolveDesiredOrchestratorTools(true, false, ["read", "subagent"], ["subagent", "subagent_kill"]),
			["subagent"],
			"a set the user chose is filtered as it is",
		);

		assert.deepEqual(resolveDesiredOrchestratorTools(false, true, ["subagent"], ["read", "subagent"]), [
			"read",
			"subagent",
		]);
	});

	void it("disabling the mode drops from the baseline only the mode's tools that were switched off meanwhile", () => {
		assert.deepEqual(
			deriveNormalToolsOnDisable([], ["read", "bash", "subagent", "subagent_kill"], ["subagent"]),
			["read", "bash", "subagent_kill"],
			"a mode with a single allowed tool still tracks that tool",
		);

		assert.deepEqual(
			deriveNormalToolsOnDisable(["read"], ["read", "subagent", "subagent_kill"], []),
			["read"],
			"without a mode record, the allowed baseline tools are the ones expected live",
		);

		assert.deepEqual(
			deriveNormalToolsOnDisable(["subagent", "codemode"], ["read", "subagent"], ["subagent"]),
			["read", "subagent", "codemode"],
			"tools that became active meanwhile join the baseline",
		);
	});
});
