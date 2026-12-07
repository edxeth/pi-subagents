import { fileURLToPath } from "node:url";
import {
	type AgentToolResult,
	discoverAndLoadExtensions,
	type ExtensionActions,
	type ExtensionContextActions,
	ExtensionRunner,
	ModelRegistry,
	type SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createIsolatedModelRuntime } from "./model-runtime.ts";
import { rendererTheme } from "./theme.ts";
import { assert } from "./node.ts";

const EXTENSION_ENTRY = fileURLToPath(new URL("../../src/index.ts", import.meta.url));

const modelRegistry = new ModelRegistry(await createIsolatedModelRuntime());

export interface SentParentMessage {
	customType: string;
	details?: unknown;
	text: string;
}

export interface ParentNotice {
	message: string;
	type: string | undefined;
}

export interface ParentRuntime {
	runner: ExtensionRunner;
	sent: SentParentMessage[];
	errors: string[];
	notices: ParentNotice[];
	callSubagentTool(params: Record<string, string>): Promise<AgentToolResult<unknown>>;
}

function contentText(content: string | Array<{ type: string; text?: string }>) {
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : content;
}

function coreActions(sent: SentParentMessage[], settings: SettingsManager) {
	return {
		sendMessage: (message) => {
			sent.push({ customType: message.customType, details: message.details, text: contentText(message.content) });
		},
		sendUserMessage: () => {},
		appendEntry: () => {},
		appendUsage: () => {},
		setSessionName: () => {},
		getSessionName: () => undefined,
		setLabel: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		getSettings: () => settings.getSettings(),
		setActiveTools: () => {},
		refreshTools: () => {},
		getCommands: () => [],
		setModel: async () => false,
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
	} satisfies ExtensionActions;
}

const CONTEXT_ACTIONS: ExtensionContextActions = {
	getModel: () => undefined,
	getScopedModels: () => [],
	isIdle: () => true,
	isProjectTrusted: () => false,
	getSignal: () => undefined,
	abort: () => {},
	hasPendingMessages: () => false,
	shutdown: () => {},
	getContextUsage: () => undefined,
	compact: () => {},
	getSystemPrompt: () => "base prompt",
};

export async function startParentRuntime(
	cwd: string,
	agentDir: string,
	sessionManager: SessionManager,
	reason: "startup" | "reload",
) {
	const loaded = await discoverAndLoadExtensions([EXTENSION_ENTRY], cwd, agentDir);

	assert.deepEqual(loaded.errors, [], "pi-subagents loads from its entry file");

	const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, sessionManager, modelRegistry);
	const sent: SentParentMessage[] = [];
	const errors: string[] = [];
	const notices: ParentNotice[] = [];

	runner.bindCore(coreActions(sent, SettingsManager.inMemory()), CONTEXT_ACTIONS);
	runner.setUIContext(
		{
			...runner.createContext().ui,
			theme: rendererTheme(),
			notify: (message, type) => notices.push({ message, type }),
		},
		"tui",
	);
	runner.onError((error) => errors.push(`${error.event}: ${error.error}`));
	await runner.emit({ type: "session_start", reason });

	let calls = 0;

	const parent: ParentRuntime = {
		runner,
		sent,
		errors,
		notices,
		callSubagentTool: async (params) => {
			const tool = runner.getToolDefinition("subagent");

			assert.ok(tool, "the subagent tool is registered");
			calls++;
			const id = `call-${calls}`;

			return tool.execute(id, params, undefined, undefined, runner.createToolContext(id, undefined));
		},
	};

	return parent;
}

export async function reloadParentRuntime(
	previous: ParentRuntime,
	cwd: string,
	agentDir: string,
	sessionManager: SessionManager,
) {
	await previous.runner.emit({ type: "session_shutdown", reason: "reload" });
	previous.runner.invalidate();

	return startParentRuntime(cwd, agentDir, sessionManager, "reload");
}
