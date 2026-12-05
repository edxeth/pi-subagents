import {
	contentText,
	getSystemMessageText,
	renderSystemMessageUpdate,
	type Api,
	type Context,
	type Message,
	type Model,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	createAgentSession,
	DefaultResourceLoader,
	type AgentSession,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { TestContext } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { assert, join, mkdirSync, writeFileSync } from "./index.ts";
import { createIsolatedModelRuntime } from "./model-runtime.ts";
import { offlineEndpoint } from "./offline-endpoint.ts";

const EXTENSION_PATH = join(import.meta.dirname, "..", "..", "src", "index.ts");

export const ROSTER_INTRO = "You can launch these agents as subagents with the subagent tool.";

const USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const ENV_KEYS = [
	"PI_CODING_AGENT_DIR",
	"PI_ORCHESTRATOR_MODE",
	"PI_DENY_TOOLS",
	"PI_SUBAGENT_DISABLE_DURABLE_TURN",
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_SPAWNABLE",
];

export function isolateEnv(t: TestContext) {
	const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

	t.after(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

export function writeAgentFile(dir: string, name: string, frontmatter: string[]) {
	const agentsDir = join(dir, "agent-root", "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\n${frontmatter.join("\n")}\n---\n\nAgent body.`);
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent-root");
}

export function writeAgent(dir: string, description: string) {
	writeAgentFile(dir, "reviewer", [`description: ${description}`, "mode: background"]);
}

export function messageText(message: Message) {
	if (message.role === "system") return getSystemMessageText(message);

	if (message.role === "assistant") return "";

	return contentText(message.content);
}

export function providerTexts(messages: Message[]) {
	return messages.flatMap((message, index) => {
		const text =
			message.role === "system"
				? index === 0
					? getSystemMessageText(message)
					: renderSystemMessageUpdate(message)
				: messageText(message);

		return text.length > 0 ? [text] : [];
	});
}

export function rosterCopies(messages: Message[]) {
	return providerTexts(messages).filter((text) => text.includes(ROSTER_INTRO)).length;
}

export interface Harness {
	session: AgentSession;
	manager: SessionManager;
	requests: Message[][];
	close(): Promise<void>;
}

async function subagentsExtensionWithWarn(warn: (message: string) => void) {
	const [{ default: subagentsExtension }, { provideHostTypebox }, { Type }, TypeboxValue] = await Promise.all([
		import("../../src/subagents.ts"),
		import("../../src/tools/optional-dependency.ts"),
		import("typebox"),
		import("typebox/value"),
	]);

	return ((pi) => {
		provideHostTypebox({ Type, Value: TypeboxValue });
		subagentsExtension(pi, { warn });
	}) satisfies ExtensionFactory;
}

export async function openSession(
	t: TestContext,
	dir: string,
	manager: SessionManager,
	options: { warn?: (message: string) => void } = {},
) {
	const { baseUrl } = await offlineEndpoint(t, "the roster session");
	const requests: Message[][] = [];

	const model: Model<Api> = {
		id: "offline",
		name: "Offline",
		provider: "offline",
		api: "anthropic-messages",
		baseUrl,
		reasoning: false,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	const settingsManager = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: false },
	});

	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: join(dir, "agent-root"),
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Roster section test.",
		additionalExtensionPaths: options.warn ? [] : [EXTENSION_PATH],
		extensionFactories: [
			...(options.warn ? [await subagentsExtensionWithWarn(options.warn)] : []),
			(pi) => {
				pi.on("session_before_compact", (event) => ({
					compaction: {
						summary: "Earlier work summarized.",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
					},
				}));
				pi.registerProvider("offline", {
					api: "anthropic-messages",
					baseUrl,
					apiKey: "offline-key",
					models: [model],
					streamSimple(streamModel: Model<Api>, context: Context) {
						requests.push([...context.messages]);
						const stream = new AssistantMessageEventStream();

						const message = {
							role: "assistant" as const,
							api: streamModel.api,
							provider: streamModel.provider,
							model: streamModel.id,
							timestamp: Date.now(),
							stopReason: "stop" as const,
							content: [{ type: "text" as const, text: "ok" }],
							usage: USAGE,
						};

						queueMicrotask(() => {
							stream.push({ type: "done", reason: "stop", message });
							stream.end(message);
						});

						return stream;
					},
				});
			},
		],
	});

	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: join(dir, "agent-root"),
		modelRuntime: await createIsolatedModelRuntime(),
		model,
		thinkingLevel: "off",
		tools: [],
		resourceLoader,
		sessionManager: manager,
		settingsManager,
	});

	await session.bindExtensions({ mode: "print" });

	let closed = false;

	const close = async () => {
		if (closed) return;
		closed = true;
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	};

	t.after(close);

	return { session, manager, requests, close } satisfies Harness;
}

export function lastRequest(harness: Harness) {
	const request = harness.requests.at(-1);
	assert.ok(request, "the session sent a model request");

	return request;
}

export function newSessionManager(dir: string) {
	return SessionManager.create(dir, join(dir, "sessions"));
}
