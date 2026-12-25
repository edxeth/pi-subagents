import { CHILD_RUN_RUNTIME } from "../../src/child-run/child-run-runtime.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import subagentsExtension from "../../src/index.ts";
import { runningSubagents } from "../../src/child-run/state.ts";
import { getSubagentExitSidecarPath } from "../../src/session/exit-sidecar.ts";
import { isJsonObject, type JsonObject, parseJson } from "../../src/session/session-json.ts";
import subagentDoneExtension from "../../src/child/subagent-done.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { createDeferred } from "./fixture-kit.ts";
import { offlineEndpoint } from "./offline-endpoint.ts";
import { resetSubagentState } from "./running-subagents.ts";

const OFFLINE_MODEL: Omit<Model<Api>, "baseUrl"> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	reasoning: false,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export const OUTPUT_TOKENS_PER_REPLY = 1;

const ONE_TOKEN_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: OUTPUT_TOKENS_PER_REPLY,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: OUTPUT_TOKENS_PER_REPLY,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const CHILD_ENV_KEYS = [
	"PI_CODING_AGENT_DIR",
	"PI_SUBAGENT_CACHE_DIR",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_SURFACE",
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_AGENT",
] as const;

interface CoordinatorRequest {
	messages: string;
	sidecarAtStart: JsonObject | undefined;
}

interface CoordinatorChild {
	session: AgentSession;
	requests: CoordinatorRequest[];
	readonly agentStarts: number;
	readonly shutdowns: number;
	errors: string[];
	settleBoundary: { started: Promise<void>; release(): void };
	trackChild(id: string): { finish(summary: string): void };
	sidecar(): JsonObject | undefined;
}

export async function coordinatorChild(t: TestContext) {
	const endpoint = await offlineEndpoint(t, "a coordinator child test");
	const offlineModel = { ...OFFLINE_MODEL, baseUrl: endpoint.baseUrl };
	resetSubagentState();
	const dir = await mkdtemp(join(tmpdir(), "pi-coordinator-child-"));
	const savedEnv = new Map(CHILD_ENV_KEYS.map((key) => [key, process.env[key]]));
	let stopSession: (() => Promise<void>) | undefined;

	t.after(async () => {
		await stopSession?.();

		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}

		await rm(dir, { recursive: true, force: true });
	});

	await mkdir(join(dir, "agents"));
	await writeFile(
		join(dir, "agents", "worker.md"),
		"---\nname: worker\ndescription: Offline fixture\n---\nDo nothing.\n",
	);
	const sessionFile = join(dir, "coordinator.jsonl");

	Object.assign(process.env, {
		PI_CODING_AGENT_DIR: dir,
		PI_SUBAGENT_CACHE_DIR: join(dir, "artifacts"),
		PI_SUBAGENT_AUTO_EXIT: "1",
		PI_SUBAGENT_SURFACE: "fixture-pane",
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_NAME: "coordinator",
		PI_SUBAGENT_AGENT: "worker",
	});

	const sidecarPath = getSubagentExitSidecarPath(sessionFile);

	const sidecar = () => {
		if (!existsSync(sidecarPath)) return undefined;

		const parsed = parseJson(readFileSync(sidecarPath, "utf8"));
		assert.ok(isJsonObject(parsed), `the exit sidecar ${sidecarPath} holds a JSON object`);

		return parsed;
	};

	const requests: CoordinatorRequest[] = [];
	const errors: string[] = [];
	const boundaryStarted = createDeferred<void>();
	const boundaryReleased = createDeferred<void>();
	let boundaryHeld = false;
	let agentStarts = 0;
	let shutdowns = 0;
	let mainApi: ExtensionAPI | undefined;

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false },
		retry: { enabled: false },
		defaultTools: [],
	});

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Offline coordinator child test.",
		extensionFactories: [
			subagentDoneExtension,
			(pi) => {
				mainApi = pi;
				subagentsExtension(pi);
			},
			(pi) => {
				pi.on("agent_start", () => {
					agentStarts += 1;
				});
				pi.on("agent_before_settle", async () => {
					if (boundaryHeld) return undefined;
					boundaryHeld = true;
					boundaryStarted.resolve();
					await boundaryReleased.promise;

					return undefined;
				});
				pi.registerProvider(offlineModel.provider, {
					api: offlineModel.api,
					baseUrl: offlineModel.baseUrl,
					apiKey: "offline-key",
					models: [offlineModel],
					streamSimple(model, context) {
						requests.push({ messages: JSON.stringify(context.messages), sidecarAtStart: sidecar() });
						const stream = new AssistantMessageEventStream();

						const message: AssistantMessage = {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							timestamp: Date.now(),
							stopReason: "stop",
							content: [{ type: "text", text: `reply ${requests.length}` }],
							usage: ONE_TOKEN_USAGE,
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

	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);

	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime,
		model: offlineModel,
		thinkingLevel: "off",
		tools: [],
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	stopSession = async () => {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		resetSubagentState();
	};

	await session.bindExtensions({
		mode: "tui",
		uiContext: { ...session.extensionRunner.createContext().ui },
		shutdownHandler: () => {
			shutdowns += 1;
		},
		onError: (error) => errors.push(error.error),
	});
	const api = mainApi;
	assert.ok(api, "the main extension loaded");

	const coordinator: CoordinatorChild = {
		session,
		requests,
		errors,
		get agentStarts() {
			return agentStarts;
		},
		get shutdowns() {
			return shutdowns;
		},
		settleBoundary: { started: boundaryStarted.promise, release: () => boundaryReleased.resolve() },
		trackChild(id) {
			const running: RunningSubagent = {
				id,
				name: id,
				task: "none",
				agent: "worker",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				async: true,
				autoExit: true,
				startTime: Date.now(),
				sessionFile: join(dir, `${id}.jsonl`),
			};

			const watch = createDeferred<SubagentResult>();
			runningSubagents.set(id, running);
			CHILD_RUN_RUNTIME.wireSubagentSteerBack(api, running, watch.promise);

			return {
				finish: (summary) =>
					watch.resolve({
						name: id,
						task: running.task,
						summary,
						exitCode: 0,
						elapsed: 1,
						sessionFile: running.sessionFile,
					}),
			};
		},
		sidecar,
	};

	return coordinator;
}
