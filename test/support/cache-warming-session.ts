import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type {
	Api,
	AssistantMessage,
	Model,
	SimpleStreamOptions,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	type CacheWarmingDecisionEvent,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import subagentsExtension from "../../src/index.ts";
import { type AdoptedJob, adoptJob } from "../../src/runtime/adopted-jobs.ts";
import { stopAllJobs } from "../../src/runtime/background-jobs.ts";
import { registerDelegatedCacheWarming } from "../../src/runtime/cache-warming-provider.ts";
import { outstandingWork } from "../../src/runtime/outstanding-work.ts";

interface CacheWarmingFixtureState {
	toolExecutions: number;
	legacyStop: boolean;
	veto: boolean;
	headerCalls: number;
	payloadCalls: number;
	vetoCalls: number;
	decisions: CacheWarmingDecisionEvent[];
	retention: "short" | "long";
	hookFailure: "none" | "header" | "payload" | "veto";
}

const TOOL_GATE_MAX_TURNS = 100;

const TICK_SETTLE_TURNS = 8;

/** Yield to the event loop until `done` holds or `turnsLeft` turns pass. */
async function flushImmediatesUntil(done: () => boolean, turnsLeft: number): Promise<void> {
	if (done() || turnsLeft <= 0) return;
	await new Promise<void>((resolve) => setImmediate(resolve));

	return flushImmediatesUntil(done, turnsLeft - 1);
}

/** Start an in-memory SDK parent with a terminating mock tool and a network-forbidden provider. */
export async function cacheWarmingSession(
	t: TestContext,
	options: {
		api?: Api;
		retention?: "short" | "long";
		extension?: ExtensionFactory;
		expectedErrors?: string[];
		toolGate?: Promise<void>;
		/** Load the real pi-subagents entrypoint, as a nested child's extension list does. */
		childIdentity?: Record<string, string>;
		/** Parent-response usage; defaults to the shared 200k cache-read fixture. */
		usage?: Usage;
		/**
		 * What the delegate leaves running when it returns: an async child (the default), a background job in the
		 * job registry (adopted, so no process or timer runs), or nothing.
		 */
		leaves?: "child" | "job" | "nothing";
		/** The global `cacheWarming` setting; "unset" leaves Pi's own default ("idle" since Pi 1.5.1). */
		cacheWarming?: "streaming" | "idle" | "off" | "unset";
		/**
		 * Pi's own warmer runs as under "idle" and so keeps warming after the run settles, while extensions still read
		 * "streaming" from the settings: a Pi that warms waits itself, with Pi's real warmer.
		 */
		piWarmsWaits?: boolean;
	} = {},
) {
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in cache-warming tests");
	});
	const dir = await mkdtemp(join(tmpdir(), "pi-cache-warming-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const savedEnv = new Map<string, string | undefined>();

	if (options.childIdentity) {
		// The real extension registers only when a named agent exists.
		await mkdir(join(dir, "agents"));
		await writeFile(
			join(dir, "agents", "worker.md"),
			"---\nname: worker\ndescription: Offline fixture\n---\nDo nothing.\n",
		);

		for (const key of ["PI_CODING_AGENT_DIR", ...Object.keys(options.childIdentity)])
			savedEnv.set(key, process.env[key]);
		process.env.PI_CODING_AGENT_DIR = dir;
		Object.assign(process.env, options.childIdentity);
	}

	const settings = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
		defaultTools: [],
	});

	const cacheWarming = options.cacheWarming ?? "streaming";

	if (cacheWarming !== "unset") settings.setCacheWarmingMode(cacheWarming);

	// Pi's warmer reads the mode through this method; extensions read the raw settings through getSettings().
	if (options.piWarmsWaits) t.mock.method(settings, "getCacheWarmingMode", () => "idle");

	const model: Model<Api> = {
		id: "offline",
		name: "Offline fixture",
		provider: "offline",
		api: options.api ?? "anthropic-messages",
		baseUrl: "https://invalid.example",
		reasoning: false,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 1000,
		promptCache: { short: 300, long: 3600 },
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	};

	const calls: Array<{
		context: TranscriptContext;
		options: SimpleStreamOptions;
		payload: unknown;
	}> = [];

	const parentUsage: Usage = options.usage ?? {
		input: 0,
		output: 1,
		cacheRead: 200_000,
		cacheWrite: 0,
		totalTokens: 200_001,
		cost: {
			input: 0,
			output: 0.000025,
			cacheRead: 0.1,
			cacheWrite: 0,
			total: 0.100025,
		},
	};

	const errors: string[] = [];
	const notices: string[] = [];

	const state: CacheWarmingFixtureState = {
		toolExecutions: 0,
		legacyStop: false,
		veto: false,
		headerCalls: 0,
		payloadCalls: 0,
		vetoCalls: 0,
		decisions: [],
		retention: options.retention ?? "short",
		hookFailure: "none",
	};

	const lifetime = new AbortController();
	let binding: ReturnType<typeof registerDelegatedCacheWarming>;
	let terminalInput: TerminalInputHandler | undefined;
	let job: AdoptedJob | undefined;
	outstandingWork.running.clear();
	const manager = SessionManager.inMemory(dir);

	// Pi rebuilds custom messages on every projection, so its own warmer finds a context with the roster changed
	// (README: in a session with the subagent roster Pi's idle warmer stops when the run ends). Leave it out there.
	const rosterId = options.piWarmsWaits
		? undefined
		: manager.appendCustomMessageEntry("subagent_roster", "Unchanged roster", false, {});

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Offline lifecycle test.",
		extensionFactories: [
			...(options.extension ? [options.extension] : []),
			(pi) => {
				if (options.childIdentity) subagentsExtension(pi);
				else binding = registerDelegatedCacheWarming(pi, lifetime.signal, () => state.legacyStop);
				pi.on("before_provider_headers", (event) => {
					if (state.hookFailure === "header") throw new Error("header hook failed");
					event.headers["x-test-dynamic"] = String(++state.headerCalls);
				});
				pi.on("before_provider_request", () => {
					if (state.hookFailure === "payload") throw new Error("payload hook failed");
					state.payloadCalls++;
				});
				pi.on("cache_warming_decision", (event) => {
					if (state.hookFailure === "veto") throw new Error("veto hook failed");
					state.decisions.push({ ...event });
					state.vetoCalls++;

					return state.veto ? { action: "stop" } : undefined;
				});
				pi.on("turn_end", () => {});
				pi.registerTool({
					name: "mock_delegate",
					label: "Delegate",
					description: "Offline terminating delegate",
					parameters: Type.Object({}),
					async execute() {
						state.toolExecutions++;

						if (options.leaves === "job") {
							job = adoptJob({
								command: "offline job",
								cwd: dir,
								logPathFor: (id) => join(dir, `${id}.log`),
								abort: () => {},
								onEnd: () => {},
							});
						}

						if ((options.leaves ?? "child") === "child")
							outstandingWork.running.set("child", {
								id: "child",
								name: "child",
								task: "offline",
								mode: "background",
								executionState: "running",
								deliveryState: "detached",
								parentClosePolicy: "terminate",
								async: true,
								sessionFile: "unused",
								startTime: Date.now(),
								abortController: new AbortController(),
							});

						if (options.toolGate) await options.toolGate;

						return {
							content: [{ type: "text", text: "started" }],
							details: {},
							// Pi's own warmer keeps only a context that the run's last request sent: end with a reply.
							terminate: !options.piWarmsWaits,
						};
					},
				});
				pi.registerProvider(model.provider, {
					api: model.api,
					baseUrl: model.baseUrl,
					apiKey: "offline-key",
					models: [model],
					streamSimple(m, requestContext, streamOptions = {}) {
						const stream = new AssistantMessageEventStream();

						const replies = options.piWarmsWaits === true && requestContext.messages.at(-1)?.role === "toolResult";

						const message: AssistantMessage = {
							role: "assistant",
							api: m.api,
							provider: m.provider,
							model: m.id,
							timestamp: Date.now(),
							stopReason: replies ? "stop" : "toolUse",
							content: replies
								? [{ type: "text", text: "Delegated." }]
								: [
										{
											type: "toolCall",
											id: `call-${calls.length}`,
											name: "mock_delegate",
											arguments: {},
										},
									],
							usage: parentUsage,
						};

						const deliver = async (): Promise<void> => {
							try {
								const payload =
									m.api === "anthropic-messages"
										? {
												cache_control:
													state.retention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" },
											}
										: {
												prompt_cache_retention: state.retention === "long" ? "24h" : "in_memory",
											};

								const transformed = await streamOptions.onPayload?.(payload, m);
								calls.push({
									context: requestContext,
									options: streamOptions,
									payload: transformed ?? payload,
								});
								stream.push({ type: "done", reason: replies ? "stop" : "toolUse", message });
								stream.end(message);
							} catch (error) {
								stream.push({
									type: "error",
									reason: "error",
									error: {
										...message,
										stopReason: "error",
										errorMessage: String(error),
									},
								});
								stream.end();
							}
						};

						queueMicrotask(() => void deliver());

						return stream;
					},
				});
			},
		],
	});

	await loader.reload();
	assert.equal(loader.getExtensions().errors.length, 0);

	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		model,
		thinkingLevel: "off",
		tools: ["mock_delegate"],
		resourceLoader: loader,
		sessionManager: manager,
		settingsManager: settings,
	});

	t.after(async () => {
		job?.settle({ exitCode: 0 });
		await stopAllJobs();
		binding?.dispose();

		if (options.childIdentity)
			await session.extensionRunner?.emit({
				type: "session_shutdown",
				reason: "quit",
			});
		session.dispose();

		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}

		outstandingWork.running.clear();
		assert.deepEqual(errors, options.expectedErrors ?? []);
	});
	await session.bindExtensions({
		mode: "tui",
		onError: (error) => errors.push(error.error),
		uiContext: {
			...session.extensionRunner.createContext().ui,
			notify: (message) => {
				notices.push(message);
			},
			onTerminalInput: (handler) => {
				terminalInput = handler;

				return () => {
					terminalInput = undefined;
				};
			},
		},
	});
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	const prompt = session.prompt("Delegate.");

	if (options.toolGate) {
		await flushImmediatesUntil(() => state.toolExecutions > 0, TOOL_GATE_MAX_TURNS);
	} else await prompt;
	assert.equal(session.isIdle, !options.toolGate);
	assert.equal(state.toolExecutions, 1);
	assert.ok(binding || options.childIdentity);

	return {
		notices,
		prompt,
		session,
		runtime,
		manager,
		settings,
		get warmer() {
			assert.ok(binding, "Nested fixtures observe session status, not a private warmer");

			return binding.warmer;
		},
		calls,
		state,
		/** The roster message the session starts with; `piWarmsWaits` sessions have none. */
		get rosterId() {
			assert.ok(rosterId, "this session has no roster");

			return rosterId;
		},
		/** The background job the delegate left running (`leaves: "job"`). */
		get job() {
			assert.ok(job, "the delegate left no job");

			return job;
		},
		lifetime,
		escape: () => terminalInput?.("\x1b"),
		async tick(ms: number) {
			t.mock.timers.tick(ms);

			await flushImmediatesUntil(() => false, TICK_SETTLE_TURNS);
		},
	};
}
