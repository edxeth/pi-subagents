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

/**
 * A parent Pi runtime for pi-subagents, built the way Pi's `AgentSession`
 * builds one: the extension is loaded from its entry file by Pi's own loader
 * (a fresh module evaluation every time, as on `/reload`), bound to an
 * `ExtensionRunner` with a UI, and started with `session_start`. No model
 * runs; a test calls the subagent tool as the model's tool call would.
 */

const EXTENSION_ENTRY = fileURLToPath(new URL("../../src/index.ts", import.meta.url));

const modelRegistry = new ModelRegistry(await createIsolatedModelRuntime());

/** A custom message the extension sent to the parent session. */
export interface SentParentMessage {
	customType: string;
	details?: unknown;
	text: string;
}

/** A notice the extension showed on the parent's screen. */
export interface ParentNotice {
	message: string;
	type: string | undefined;
}

export interface ParentRuntime {
	runner: ExtensionRunner;
	/** Custom messages this runtime's extension sent, in order. */
	sent: SentParentMessage[];
	/** Errors the extension's handlers raised; Pi reports them instead of throwing. */
	errors: string[];
	/** Notices the extension showed through `ctx.ui.notify`, in order. */
	notices: ParentNotice[];
	/** Call the subagent tool with `params`, as one tool call of the model. */
	callSubagentTool(params: Record<string, string>): Promise<AgentToolResult<unknown>>;
}

function contentText(content: string | Array<{ type: string; text?: string }>): string {
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : content;
}

function coreActions(sent: SentParentMessage[], settings: SettingsManager): ExtensionActions {
	return {
		sendMessage: (message) => {
			sent.push({ customType: message.customType, details: message.details, text: contentText(message.content) });
		},
		sendUserMessage: () => {},
		appendEntry: () => {},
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
	};
}

const CONTEXT_ACTIONS: ExtensionContextActions = {
	getModel: () => undefined,
	getScopedModels: () => [],
	isIdle: () => true,
	isProjectTrusted: () => true,
	getSignal: () => undefined,
	abort: () => {},
	hasPendingMessages: () => false,
	shutdown: () => {},
	getContextUsage: () => undefined,
	compact: () => {},
	getSystemPrompt: () => "base prompt",
};

/** Load pi-subagents afresh for the session in `sessionManager` and emit `session_start` with `reason`. */
export async function startParentRuntime(
	cwd: string,
	agentDir: string,
	sessionManager: SessionManager,
	reason: "startup" | "reload",
): Promise<ParentRuntime> {
	const loaded = await discoverAndLoadExtensions([EXTENSION_ENTRY], cwd, agentDir);

	assert.deepEqual(loaded.errors, [], "pi-subagents loads from its entry file");

	const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, sessionManager, modelRegistry);
	const sent: SentParentMessage[] = [];
	const errors: string[] = [];
	const notices: ParentNotice[] = [];

	runner.bindCore(coreActions(sent, SettingsManager.inMemory()), CONTEXT_ACTIONS);
	// Pi spreads the UI into its own wrapper, so the UI is a plain object: Pi's no-op UI with a theme to render with,
	// and a notify that records what the user would see.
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

	return {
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
}

/**
 * Pi's `AgentSession.reload()` in the same process: `session_shutdown` with
 * reason `reload` on the old runtime, which then turns stale (its `pi` and
 * `ctx` throw on use), and a fresh load of the extension started with
 * `session_start` reason `reload`.
 */
export async function reloadParentRuntime(
	previous: ParentRuntime,
	cwd: string,
	agentDir: string,
	sessionManager: SessionManager,
): Promise<ParentRuntime> {
	await previous.runner.emit({ type: "session_shutdown", reason: "reload" });
	previous.runner.invalidate();

	return startParentRuntime(cwd, agentDir, sessionManager, "reload");
}
