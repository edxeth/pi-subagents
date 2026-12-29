import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Api, AssistantMessage, Model, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { subscribeJobs } from "../../src/jobs/background-jobs.ts";
import { listForegroundCalls, subscribeForegroundCalls } from "../../src/child-state/foreground-bash-calls.ts";
import { installChildJobLifecycle } from "../../src/child/child-job-lifecycle.ts";
import { assert } from "./index.ts";
import { offlineEndpoint } from "./offline-endpoint.ts";
import { resetRuntimeSlots } from "./runtime-slots.ts";
import { endStartedJobs } from "./started-processes.ts";

const MODEL: Omit<Model<Api>, "baseUrl"> = {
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

export type ScriptedReply = AssistantMessage["content"];

export const SILENT = "silent";

export interface FailedReply {
	errorMessage: string;
}

export type ModelScript = (
	request: TranscriptContext,
	index: number,
) => ScriptedReply | FailedReply | typeof SILENT | Promise<ScriptedReply>;

function assistantMessage(content: ScriptedReply, stopReason: AssistantMessage["stopReason"], contextTokens = 1) {
	return {
		role: "assistant",
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		timestamp: Date.now(),
		stopReason,
		content,
		usage: {
			input: contextTokens - 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: contextTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} satisfies AssistantMessage;
}

function silentUntilAborted(signal: AbortSignal | undefined) {
	const stream = new AssistantMessageEventStream();

	const abort = () => {
		const error = assistantMessage([], "aborted");

		stream.push({ type: "error", reason: "aborted", error });
		stream.end(error);
	};

	if (signal?.aborted) abort();
	else signal?.addEventListener("abort", abort, { once: true });

	return stream;
}

function failedReply({ errorMessage }: FailedReply) {
	const stream = new AssistantMessageEventStream();
	const error: AssistantMessage = { ...assistantMessage([], "error"), errorMessage };

	queueMicrotask(() => {
		stream.push({ type: "error", reason: "error", error });
		stream.end(error);
	});

	return stream;
}

function assistantReply(content: ScriptedReply, contextTokens: number | undefined) {
	return replyLater(Promise.resolve(content), contextTokens);
}

function replyLater(reply: Promise<ScriptedReply>, contextTokens?: number) {
	const stream = new AssistantMessageEventStream();

	const send = async () => {
		const content = await reply;
		const stopReason = content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
		const message = assistantMessage(content, stopReason, contextTokens);

		stream.push({ type: "done", reason: stopReason === "toolUse" ? "toolUse" : "stop", message });
		stream.end(message);
	};

	void send();

	return stream;
}

export function bashCall(id: string, command: string, timeout?: number) {
	const call: ToolCall = { type: "toolCall", id, name: "bash", arguments: { command } };

	if (timeout !== undefined) call.arguments.timeout = timeout;

	return call;
}

export function codemodeCall(id: string, code: string) {
	return { type: "toolCall" as const, id, name: "codemode", arguments: { code } };
}

export function done(text = "done") {
	return [{ type: "text" as const, text }];
}

export interface MovableBashOptions {
	mode?: "print" | "tui";
	lifecycle?: (pi: Parameters<ExtensionFactory>[0]) => void;
	extra?: ExtensionFactory[];
	before?: ExtensionFactory[];
	onShutdown?: () => void;
	// WARNING: without it Pi neither compacts nor repeats a failed request, so that a session does only what its script says.
	recovery?: { contextTokens?: (index: number) => number; retryPauseMs?: number };
}

interface ToolResultSeen {
	id: string;
	text: string;
	isError: boolean;
}

export async function movableBashSession(t: TestContext, script: ModelScript, options: MovableBashOptions = {}) {
	resetRuntimeSlots("foregroundBash");
	const endpoint = await offlineEndpoint(t, "a movable bash session");
	const model = { ...MODEL, baseUrl: endpoint.baseUrl };
	const dir = await mkdtemp(join(tmpdir(), "pi-movable-bash-"));
	const jobLogs = join(dir, "job-logs");

	mkdirSync(jobLogs, { mode: 0o700 });
	const savedRoot = process.env.PI_JOB_LOG_TEMP_ROOT;

	process.env.PI_JOB_LOG_TEMP_ROOT = jobLogs;

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: options.recovery !== undefined, keepRecentTokens: 1 },
		retry: { enabled: options.recovery?.retryPauseMs !== undefined, baseDelayMs: options.recovery?.retryPauseMs },
	});

	const requests: TranscriptContext[] = [];
	const updates = new Map<string, string>();
	const updateCounts = new Map<string, number>();
	const ends = new Map<string, unknown>();
	const waiting = new Set<() => void>();

	const lookAgain = () => {
		for (const look of waiting) look();
	};

	const changed = () => {
		lookAgain();
		setImmediate(lookAgain);
	};

	const until = (condition: () => boolean) =>
		new Promise<void>((resolve) => {
			const look = () => {
				if (!condition()) return;
				waiting.delete(look);
				resolve();
			};

			waiting.add(look);
			look();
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
		extensionFactories: [
			...(options.before ?? []),
			options.lifecycle ?? ((pi) => void installChildJobLifecycle(pi)),
			createCodemodeExtension({ models: false }),
			...(options.extra ?? []),
			(pi) => {
				pi.on("tool_execution_end", (event) => {
					ends.set(event.toolCallId, event.result);
				});
				pi.on("tool_execution_update", (event) => {
					const text = event.partialResult.content
						.flatMap((part: { type: string; text?: string }) => (part.type === "text" ? [part.text ?? ""] : []))
						.join("\n");

					updates.set(event.toolCallId, text);
					updateCounts.set(event.toolCallId, (updateCounts.get(event.toolCallId) ?? 0) + 1);
					changed();
				});
				pi.on("session_start", () => pi.setActiveTools([...new Set([...pi.getActiveTools(), "codemode"])]));
				pi.registerProvider("offline", {
					api: MODEL.api,
					baseUrl: model.baseUrl,
					apiKey: "offline-key",
					models: [model],
					streamSimple(_model, context, streamOptions) {
						requests.push(context);
						changed();
						const index = requests.length - 1;
						const reply = script(context, index);

						if (reply instanceof Promise) return replyLater(reply);

						if (reply === SILENT) return silentUntilAborted(streamOptions?.signal);

						return "errorMessage" in reply
							? failedReply(reply)
							: assistantReply(reply, options.recovery?.contextTokens?.(index));
					},
				});
			},
		],
	});

	await loader.reload();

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
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	const unsubscribe = [subscribeForegroundCalls(changed), subscribeJobs(changed), session.subscribe(changed)];
	let stopped = false;

	const stop = async () => {
		if (stopped) return;
		stopped = true;
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	};

	t.after(async () => {
		try {
			await stop();
		} finally {
			await endStartedJobs();
		}

		for (const off of unsubscribe) off();

		if (savedRoot === undefined) delete process.env.PI_JOB_LOG_TEMP_ROOT;
		else process.env.PI_JOB_LOG_TEMP_ROOT = savedRoot;
		resetRuntimeSlots("foregroundBash");
		await rm(dir, { recursive: true, force: true });
	});
	await session.bindExtensions({ mode: options.mode ?? "tui", shutdownHandler: options.onShutdown });

	return {
		session,
		dir,
		requests,
		until,
		changed,
		stop,
		release: (name: string) => writeFileSync(join(dir, name), ""),
		structuredResult(callId: string) {
			const result = ends.get(callId);

			return result instanceof Object && "structuredContent" in result ? result.structuredContent : undefined;
		},
		async running(count = 1) {
			await until(() => listForegroundCalls().length >= count);

			return listForegroundCalls();
		},
		async output(callId: string, text: string) {
			await until(() => updates.get(callId)?.includes(text) === true);
		},
		updateCount: (callId: string) => updateCounts.get(callId) ?? 0,
		results() {
			const last = requests.at(-1);

			return (last?.messages ?? []).flatMap((message) => {
				if (message.role !== "toolResult") return [];
				const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

				return [{ id: message.toolCallId, text, isError: message.isError } satisfies ToolResultSeen];
			});
		},
		customMessages(customType: string) {
			return session.messages.flatMap((message) =>
				message.role === "custom" && message.customType === customType ? [JSON.stringify(message.content)] : [],
			);
		},
		assertOffline() {
			assert.deepEqual(endpoint.requests, [], "nothing reached the network");
		},
		file: (name: string) => join(dir, name),
		exists: (name: string) => existsSync(join(dir, name)),
	};
}

export function waitingCommand(name: string, code = 0) {
	return `echo started; while [ ! -f ${name} ]; do sleep 0.05; done; echo finished; exit ${code}`;
}
