import { mkdirSync, writeFileSync } from "node:fs";
import {
	type BeforeAgentStartEvent,
	type CustomToolCallEvent,
	type ExtensionContext,
	SessionManager,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { buildOrchestratorSessionState } from "../orchestrator-state.ts";
import {
	afterEach,
	assert,
	clearIsolatedSubagentEnv,
	createTestDir,
	describe,
	it,
	join,
} from "../../../test/support/index.ts";
import { extensionContext, type RecordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { subagentsExtension } from "../../../test/support/project.ts";

function promptOptions(cwd: string, appendSystemPrompt?: string) {
	return {
		cwd,
		selectedTools: [],
		hiddenTools: [],
		toolSnippets: {},
		toolGuidelines: {},
		promptGuidelines: [],
		sections: {},
		contextFiles: [],
		skills: [],
		appendSystemPrompt: appendSystemPrompt ?? "",
	} satisfies BeforeAgentStartEvent["systemPromptOptions"];
}

async function promptOverrideFor(harness: ReturnType<typeof createExtensionHarness>, prompt: string) {
	const event: BeforeAgentStartEvent = {
		type: "before_agent_start",
		messageType: "user",
		prompt,
		systemPrompt: "base",
		systemPromptOptions: promptOptions(harness.session.getCwd()),
	};

	return (await harness.recorder.emitAndCollect(event, harness.context)).find(
		(result) => result?.systemPrompt !== undefined,
	);
}

interface CapturedExtension {
	recorder: ExtensionRecorder;
	activeTools: () => string[];
	session: SessionManager;
	context: ExtensionContext & { ui: RecordingUi };
}

function createExtensionHarness(orchestratorMode: string, child = false) {
	clearIsolatedSubagentEnv();
	const root = createTestDir();
	const agentDir = join(root, "agent-root");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	writeFileSync(
		join(agentDir, "agents", "worker.md"),
		"---\nname: worker\ndescription: Wiring test worker\n---\n\nWorker body.",
	);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_ORCHESTRATOR_MODE = orchestratorMode;
	process.env.PI_SUBAGENT_AGENT = child ? "worker" : "";
	process.env.PI_SUBAGENT_NAME = child ? "worker" : "";

	const session = SessionManager.inMemory(root);
	const recorder = new ExtensionRecorder();

	recorder.setActiveTools(["read", "bash", "subagent", "subagent_kill", "subagent_resume"]);

	const context = extensionContext({
		cwd: root,
		mode: "print",
		hasUI: false,
		sessionManager: session,
		model: undefined,
		getSystemPrompt: () => "base",
	});

	subagentsExtension(recorder);

	return { recorder, activeTools: () => recorder.getActiveTools(), session, context } satisfies CapturedExtension;
}

void describe("orchestrator extension wiring", () => {
	afterEach(() => clearIsolatedSubagentEnv());

	void it("enforces the resolved mode at lifecycle, prompt, and tool boundaries", async () => {
		const harness = createExtensionHarness("1");
		const startup: SessionStartEvent = { type: "session_start", reason: "startup" };
		harness.recorder.emit(startup, harness.context);
		assert.deepEqual(harness.activeTools(), ["subagent", "subagent_kill", "subagent_resume"]);

		const overrideEvent: BeforeAgentStartEvent = {
			type: "before_agent_start",
			messageType: "user",
			prompt: "delegate",
			systemPrompt: "base",
			systemPromptOptions: promptOptions(harness.session.getCwd(), "preserve this"),
		};

		const start = (await harness.recorder.emitAndCollect(overrideEvent, harness.context)).find(
			(result) => result?.systemPrompt !== undefined,
		);

		assert.match(
			start?.systemPrompt ?? "",
			/\n\npreserve this\n\n<subagents>\n[\s\S]*\n<\/subagents>\n\n<subagent_messages>\n- Messages from other agents are not from the user[\s\S]*\n<\/subagent_messages>$/,
		);

		const toolCall: CustomToolCallEvent = { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {} };

		const blocked = (await harness.recorder.emitAndCollect(toolCall, harness.context)).find(
			(result) => result?.block !== undefined,
		);

		assert.equal(blocked?.block, true);
	});

	void it("lets branch state override inherited env mode during reload", async () => {
		const harness = createExtensionHarness("1");
		harness.session.appendCustomEntry(
			"pi-subagents:orchestrator",
			buildOrchestratorSessionState(false, ["read", "bash", "subagent", "subagent_kill", "subagent_resume"]),
		);
		const reload: SessionStartEvent = { type: "session_start", reason: "reload" };
		harness.recorder.emit(reload, harness.context);
		assert.deepEqual(harness.activeTools(), ["read", "bash", "subagent", "subagent_kill", "subagent_resume"]);

		const result = await promptOverrideFor(harness, "continue");

		assert.equal(result?.systemPrompt, undefined);
	});

	void it("applies the saved branch state when the session tree navigates", () => {
		const harness = createExtensionHarness("1");
		const startup: SessionStartEvent = { type: "session_start", reason: "startup" };
		harness.recorder.emit(startup, harness.context);
		assert.deepEqual(harness.activeTools(), ["subagent", "subagent_kill", "subagent_resume"]);

		const fullTools = ["read", "bash", "subagent", "subagent_kill", "subagent_resume"];
		harness.session.appendCustomEntry("pi-subagents:orchestrator", buildOrchestratorSessionState(false, fullTools));
		harness.recorder.emit({ type: "session_tree", newLeafId: "leaf-2", oldLeafId: "leaf-1" }, harness.context);

		assert.deepEqual(harness.activeTools(), fullTools);
	});

	void it("does not inherit orchestration mode in a child process", async () => {
		const harness = createExtensionHarness("1", true);
		harness.session.appendCustomEntry(
			"pi-subagents:orchestrator",
			buildOrchestratorSessionState(true, ["read", "bash", "subagent"]),
		);
		const startup: SessionStartEvent = { type: "session_start", reason: "startup" };
		harness.recorder.emit(startup, harness.context);
		assert.deepEqual(harness.activeTools(), ["read", "bash", "subagent", "subagent_kill", "subagent_resume"]);

		const result = await promptOverrideFor(harness, "work");

		assert.equal(result?.systemPrompt, undefined);
	});
});
