import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { inboxPathForSession } from "../../src/session/inbox.ts";
import { isJsonObject, parseJson, readJsonString } from "../../src/session/session-json.ts";
import { createDeferred, type Deferred } from "./fixtures.ts";
import { PARENT_INBOX } from "./message-receiver-harness.ts";

/**
 * A real Pi `AgentSession` (the SDK's `createAgentSession`) that loads a
 * child's message receiver, so a test sees Pi's own dispatch of the custom
 * messages the receiver sends: `sendCustomMessage` steers while a run is
 * active, starts a run (`_startRun`) for `triggerTurn: true` otherwise, and
 * appends without a run for `triggerTurn: false`. A test controls the two
 * busy states that are not a run from outside the receiver: a model reply it
 * holds until released (`holdReplies`, ended by an abort as Escape does) and a
 * manual compaction whose `session_before_compact` handler waits for the test
 * (`holdCompaction`) and then supplies the summary, so no model call is made.
 * A test can also hold an earlier extension's `agent_settled` handler
 * (`holdSettle`): Pi reports idle before it awaits the settle handlers, so
 * the receiver must not take that interval for an idle session.
 *
 * The session is the Pi devDependency in `node_modules` (1.2.0). The installed
 * Pi the user runs (1.4.0) was checked for the same code: `sendCustomMessage`,
 * `_startRun`, `_runBeforeSettleBoundary`, `_emitAgentSettled` and `isIdle`
 * in `dist/core/agent-session.js` are byte-identical in both versions.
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

const NO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The receiver's poll in these tests; the watcher usually claims first. */
const POLL_MS = 20;

export interface ReceiverSdkSession {
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	/** The child's inbox, which `PARENT_INBOX` letters go to. */
	inbox: string;
	/** `agent_start` events: one per run, including a run a custom message starts. */
	readonly runs: number;
	/** Model requests made so far. */
	readonly replies: number;
	/** Hold every later model reply until `releaseReplies`; an abort ends a held reply. */
	holdReplies(): void;
	releaseReplies(): void;
	/** Hold the next manual compaction inside `session_before_compact` until the returned release is called. */
	holdCompaction(): { entered: Promise<void>; release(): void };
	/** Hold the next `agent_settled` in an extension loaded before the receiver until the returned release is called. */
	holdSettle(): { entered: Promise<void>; release(): void };
	/** Custom messages of type `subagent_message` in the session, in order. */
	letterIdsInSession(): string[];
}

export async function receiverSdkSession(t: TestContext): Promise<ReceiverSdkSession> {
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in receiver session tests");
	});
	const dir = await mkdtemp(join(tmpdir(), "pi-receiver-session-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	// A subagent launched by the top-level session, as a launch sets it up.
	const childSession = join(dir, "child.jsonl");

	const env: NodeJS.ProcessEnv = {
		PI_SUBAGENT_SESSION: childSession,
		PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX,
		PI_SUBAGENT_PARENT_AGENT: "",
	};

	let runs = 0;
	let replies = 0;
	let replyGate: Deferred<void> | undefined;
	let compactionGate: { entered: Deferred<void>; release: Deferred<void> } | undefined;
	let settleGate: { entered: Deferred<void>; release: Deferred<void> } | undefined;

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		// One token kept: two short exchanges are enough for a manual compaction to summarize.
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
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Offline receiver test.",
		extensionFactories: [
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
				installMessageReceiver(pi, env, { pollIntervalMs: POLL_MS });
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
				pi.registerProvider(OFFLINE_MODEL.provider, {
					api: OFFLINE_MODEL.api,
					baseUrl: OFFLINE_MODEL.baseUrl,
					apiKey: "offline-key",
					models: [OFFLINE_MODEL],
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

	const sessionManager = SessionManager.inMemory(dir);

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime,
		model: OFFLINE_MODEL,
		thinkingLevel: "off",
		tools: [],
		resourceLoader: loader,
		sessionManager,
		settingsManager: settings,
	});

	const errors: string[] = [];

	t.after(async () => {
		replyGate?.resolve();
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();

		if (errors.length > 0) throw new Error(`Extension errors: ${errors.join("; ")}`);
	});

	// TUI mode: an interactive receiver, which a request can wake.
	await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error.error) });

	return {
		session,
		inbox: inboxPathForSession(childSession),
		get runs() {
			return runs;
		},
		get replies() {
			return replies;
		},
		holdReplies() {
			replyGate = createDeferred<void>();
		},
		releaseReplies() {
			replyGate?.resolve();
			replyGate = undefined;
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
			return sessionManager.getEntries().flatMap((entry) => {
				if (entry.type !== "custom_message" || entry.customType !== "subagent_message") return [];
				// Read the details as the JSON Pi persists, the way the transcript check reads them.
				const details = parseJson(JSON.stringify(entry.details ?? null));
				const letterId = isJsonObject(details) ? readJsonString(details.letterId) : undefined;

				return letterId === undefined ? [] : [letterId];
			});
		},
	};
}
