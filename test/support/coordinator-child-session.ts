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
import { resetRuntimeStateForTest, runningSubagents } from "../../src/runtime/state.ts";
import { wireSubagentSteerBack } from "../../src/runtime/wiring.ts";
import { getSubagentExitSidecarPath } from "../../src/session/exit-sidecar.ts";
import { isJsonObject, type JsonObject, parseJson } from "../../src/session/session-json.ts";
import subagentDoneExtension from "../../src/tools/subagent-done.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { createDeferred } from "./fixture-kit.ts";

/**
 * An auto-exit coordinator child as Pi runs it in a mux pane: a real `AgentSession` bound in TUI mode that loads the
 * mandatory child extension (`src/tools/subagent-done.ts`) first and the pi-subagents main extension
 * (`src/index.ts`) second, as a launch's `--extension` list does. The main extension supplies the real running
 * registry, the published running-child count, the result router and the Escape-safe delivery adapter. A third
 * extension stands for any other extension with an asynchronous `agent_before_settle` handler: it holds the
 * boundary of the first run until the test releases it.
 *
 * The coordinator's own child is tracked without a process: a `RunningSubagent` record in the real registry whose
 * outcome reaches the router through the production steer-back wiring (`wireSubagentSteerBack`) when the test
 * resolves the watcher's promise. Each model reply reports one output token, so the `done` sidecar's
 * `outputTokens` counts the replies the verdict saw.
 */

const OFFLINE_MODEL: Model<Api> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	baseUrl: "https://invalid.example",
	reasoning: false,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** Output tokens each offline reply reports. */
export const OUTPUT_TOKENS_PER_REPLY = 1;

const ONE_TOKEN_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: OUTPUT_TOKENS_PER_REPLY,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: OUTPUT_TOKENS_PER_REPLY,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The launch facts a pane coordinator child reads from its environment (an interactive launch sets them). */
const CHILD_ENV_KEYS = [
	"PI_CODING_AGENT_DIR",
	"PI_ARTIFACT_PROJECT_ROOT",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_SURFACE",
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_AGENT",
] as const;

/** A model request, with what the coordinator had published when it started. */
export interface CoordinatorRequest {
	/** The request's messages, as JSON. */
	messages: string;
	/** The exit sidecar the coordinator had written when the request started, if any. */
	sidecarAtStart: JsonObject | undefined;
}

export interface CoordinatorChild {
	session: AgentSession;
	/** Model requests, in order. */
	requests: CoordinatorRequest[];
	/** `agent_start` events: one per agent loop. */
	readonly agentStarts: number;
	/** Shutdown requests the coordinator made through Pi's shutdown handler. */
	readonly shutdowns: number;
	/** Extension errors Pi reported. */
	errors: string[];
	/** The `agent_before_settle` boundary of the first run: started, and its release. */
	settleBoundary: { started: Promise<void>; release(): void };
	/** Track a child of this coordinator in the real registry; `finish` resolves its watcher with `summary`. */
	trackChild(id: string): { finish(summary: string): void };
	/** The coordinator's exit sidecar, or undefined before it writes one. */
	sidecar(): JsonObject | undefined;
}

export async function coordinatorChild(t: TestContext): Promise<CoordinatorChild> {
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in coordinator child tests");
	});
	resetRuntimeStateForTest(() => {});
	const dir = await mkdtemp(join(tmpdir(), "pi-coordinator-child-"));
	const savedEnv = new Map(CHILD_ENV_KEYS.map((key) => [key, process.env[key]]));
	let stopSession: (() => Promise<void>) | undefined;

	// One hook, in this order: the session stops before its environment and folder go.
	t.after(async () => {
		await stopSession?.();

		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}

		await rm(dir, { recursive: true, force: true });
	});

	// The main extension registers only when a named agent exists.
	await mkdir(join(dir, "agents"));
	await writeFile(
		join(dir, "agents", "worker.md"),
		"---\nname: worker\ndescription: Offline fixture\n---\nDo nothing.\n",
	);
	const sessionFile = join(dir, "coordinator.jsonl");

	Object.assign(process.env, {
		PI_CODING_AGENT_DIR: dir,
		PI_ARTIFACT_PROJECT_ROOT: join(dir, "artifacts"),
		PI_SUBAGENT_AUTO_EXIT: "1",
		PI_SUBAGENT_SURFACE: "fixture-pane",
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_NAME: "coordinator",
		PI_SUBAGENT_AGENT: "worker",
	});

	const sidecarPath = getSubagentExitSidecarPath(sessionFile);

	const sidecar = (): JsonObject | undefined => {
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
				pi.registerProvider(OFFLINE_MODEL.provider, {
					api: OFFLINE_MODEL.api,
					baseUrl: OFFLINE_MODEL.baseUrl,
					apiKey: "offline-key",
					models: [OFFLINE_MODEL],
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
		model: OFFLINE_MODEL,
		thinkingLevel: "off",
		tools: [],
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	stopSession = async () => {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		resetRuntimeStateForTest(() => {});
	};

	// A pane child runs Pi's TUI, which binds a UI context and the shutdown handler; binding emits `session_start`.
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

	return {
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
			// What a launch does: record the child, then wire its watcher's outcome back to this session.
			runningSubagents.set(id, running);
			wireSubagentSteerBack(api, running, watch.promise);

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
}
