import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/messaging/message-receiver.ts";
import { inboxPathForSession } from "../../src/messaging/inbox.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonString } from "../../src/session/session-json.ts";
import { createDeferred, type Deferred } from "./fixture-kit.ts";
import { PARENT_INBOX } from "./message-receiver-harness.ts";
import { offlineEndpoint } from "./offline-endpoint.ts";
import { resetRuntimeSlots } from "./runtime-slots.ts";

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

const NO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const POLL_MS = 20;

export interface ReceiverSdkOptions {
	dir?: string;
	persisted?: boolean;
	pollIntervalMs?: number;
	mode?: "tui" | "rpc" | "print";
	before?: ExtensionFactory[];
	after?: ExtensionFactory[];
	skillPaths?: string[];
	notify?: (message: string, type?: "info" | "warning" | "error") => void;
}

export interface ReceiverSdkSession {
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	dir: string;
	sessionFile: string;
	inbox: string;
	readonly runs: number;
	readonly replies: number;
	readonly passes: number;
	holdReplies(): void;
	releaseReplies(): void;
	failNextReply(errorMessage: string): void;
	holdCompaction(): { entered: Promise<void>; release(): void };
	holdSettle(): { entered: Promise<void>; release(): void };
	letterIdsInSession(): string[];
	letterIdsInFile(): string[];
	pressEscape(): void;
	crash(): Promise<void>;
}

function letterIdOf(value: JsonValue) {
	if (!isJsonObject(value) || value.type !== "custom_message" || value.customType !== "subagent_message") return [];
	const letterId = isJsonObject(value.details) ? readJsonString(value.details.letterId) : undefined;

	return letterId === undefined ? [] : [letterId];
}

export async function receiverSdkSession(t: TestContext, options: ReceiverSdkOptions = {}) {
	const endpoint = await offlineEndpoint(t, "a receiver session test");
	const offlineModel = { ...OFFLINE_MODEL, baseUrl: endpoint.baseUrl };
	const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "pi-receiver-session-")));

	const childSession = join(dir, "child.jsonl");

	const env: NodeJS.ProcessEnv = {
		PI_SUBAGENT_SESSION: childSession,
		PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX,
		PI_SUBAGENT_PARENT_AGENT: "",
	};

	let runs = 0;
	let replies = 0;
	let passes = 0;
	let replyGate: Deferred<void> | undefined;
	let nextReplyError: string | undefined;
	let compactionGate: { entered: Deferred<void>; release: Deferred<void> } | undefined;
	let crashed = false;
	let settleGate: { entered: Deferred<void>; release: Deferred<void> } | undefined;

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: false },
		defaultTools: [],
	});

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		additionalSkillPaths: options.skillPaths,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Offline receiver test.",
		extensionFactories: [
			...(options.before ?? []),
			(pi) => {
				pi.on("agent_settled", async () => {
					const gate = settleGate;
					settleGate = undefined;

					if (gate) {
						gate.entered.resolve();
						await gate.release.promise;
					}
				});
			},
			(pi) => {
				installMessageReceiver(pi, env, {
					pollIntervalMs: options.pollIntervalMs ?? POLL_MS,
					onPass: () => {
						passes += 1;
					},
				});
				pi.on("agent_start", () => {
					runs += 1;
				});
				pi.on("session_before_compact", async (event) => {
					const gate = compactionGate;
					compactionGate = undefined;

					if (gate) {
						gate.entered.resolve();
						await gate.release.promise;
					}

					return {
						compaction: {
							summary: "Earlier work summarized.",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					};
				});
				pi.registerProvider(offlineModel.provider, {
					api: offlineModel.api,
					baseUrl: offlineModel.baseUrl,
					apiKey: "offline-key",
					models: [offlineModel],
					streamSimple(model, _context, streamOptions = {}) {
						replies += 1;
						const stream = new AssistantMessageEventStream();

						const message: AssistantMessage = {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							timestamp: Date.now(),
							stopReason: "stop",
							content: [{ type: "text", text: "Done." }],
							usage: NO_USAGE,
						};

						if (nextReplyError !== undefined) {
							const failed: AssistantMessage = {
								...message,
								stopReason: "error",
								content: [],
								errorMessage: nextReplyError,
							};

							nextReplyError = undefined;
							stream.push({ type: "error", reason: "error", error: failed });
							stream.end(failed);

							return stream;
						}

						const gate = replyGate;
						const signal = streamOptions.signal;

						const finish = () => {
							if (signal?.aborted) {
								const aborted: AssistantMessage = { ...message, stopReason: "aborted", content: [] };
								stream.push({ type: "error", reason: "aborted", error: aborted });
								stream.end();

								return;
							}

							stream.push({ type: "done", reason: "stop", message });
							stream.end(message);
						};

						signal?.addEventListener("abort", finish, { once: true });

						const replyWhenReleased = async () => {
							await gate?.promise;

							if (!signal?.aborted) finish();
						};

						void replyWhenReleased();

						return stream;
					},
				});
			},
			...(options.after ?? []),
		],
	});

	await loader.reload();

	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const sessionManager = options.persisted ? SessionManager.open(childSession, dir, dir) : SessionManager.inMemory(dir);

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime,
		model: offlineModel,
		thinkingLevel: "off",
		tools: [],
		resourceLoader: loader,
		sessionManager,
		settingsManager: settings,
	});

	const errors: string[] = [];

	t.after(async () => {
		if (crashed) return;
		replyGate?.resolve();
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();

		if (errors.length > 0) throw new Error(`Extension errors: ${errors.join("; ")}`);
	});

	// WARNING: register this after the shutdown hook above: node:test runs `after` hooks in registration order, and the receiver writes into `dir` until it stops.
	if (!options.dir) t.after(() => rm(dir, { recursive: true, force: true }));

	const uiContext = options.notify
		? { ...session.extensionRunner.createContext().ui, notify: options.notify }
		: undefined;

	await session.bindExtensions({
		mode: options.mode ?? "tui",
		uiContext,
		onError: (error) => errors.push(error.error),
	});
	const inbox = inboxPathForSession(childSession);

	const receiver: ReceiverSdkSession = {
		session,
		dir,
		sessionFile: childSession,
		inbox,
		get runs() {
			return runs;
		},
		get replies() {
			return replies;
		},
		get passes() {
			return passes;
		},
		holdReplies() {
			replyGate = createDeferred<void>();
		},
		releaseReplies() {
			replyGate?.resolve();
			replyGate = undefined;
		},
		failNextReply(errorMessage) {
			nextReplyError = errorMessage;
		},
		holdCompaction() {
			const gate = { entered: createDeferred<void>(), release: createDeferred<void>() };
			compactionGate = gate;

			return { entered: gate.entered.promise, release: () => gate.release.resolve() };
		},
		holdSettle() {
			const gate = { entered: createDeferred<void>(), release: createDeferred<void>() };
			settleGate = gate;

			return { entered: gate.entered.promise, release: () => gate.release.resolve() };
		},
		letterIdsInSession() {
			return sessionManager.getEntries().flatMap((entry) => letterIdOf(parseJson(JSON.stringify(entry))));
		},
		letterIdsInFile() {
			if (!existsSync(childSession)) return [];

			return readFileSync(childSession, "utf8")
				.split("\n")
				.filter((line) => line.trim() !== "")
				.flatMap((line) => letterIdOf(parseJson(line)));
		},
		pressEscape() {
			session.clearQueue();
			void session.abort();
		},
		async crash() {
			crashed = true;
			const transcript = existsSync(childSession) ? readFileSync(childSession) : undefined;
			const inboxCopy = join(dir, "inbox-at-crash");
			cpSync(inbox, inboxCopy, { recursive: true });
			resetRuntimeSlots("messageReceiver");
			session.dispose();
			rmSync(childSession, { force: true });

			if (transcript) writeFileSync(childSession, transcript);
			rmSync(inbox, { recursive: true, force: true });
			cpSync(inboxCopy, inbox, { recursive: true });
			rmSync(inboxCopy, { recursive: true, force: true });
		},
	};

	return receiver;
}
