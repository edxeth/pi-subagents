import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { Api, AssistantMessage, Model, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { publishLetter } from "../../src/runtime/message-sender.ts";
import { createLetterId, inboxPathForSession } from "../../src/session/inbox.ts";
import { readJsonString } from "../../src/session/session-json.ts";
import { answerLetters, exitedPid, QUESTION, sidecar } from "../support/child-question.ts";
import { assert } from "../support/index.ts";
import { subagentDoneExtension } from "../support/project.ts";

/**
 * A question batched with another tool call in one model response, in a real
 * Pi session (the SDK's `createAgentSession`) that loads the child extension
 * as a background `pi -p` child does; an offline provider scripts the model
 * (ADR 0006, "Questions"). Pi ends the loop on `terminate` only when every
 * tool in the batch agrees, so the ask-and-end path relies on the 750 ms
 * forced exit; the live path must not stop the batch's other tool.
 */

const MODEL: Model<Api> = {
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

/** Each scripted reply waits this long, so a model that keeps calling tools makes a bounded number of requests. */
const REPLY_DELAY_MS = 40;

/** A model that keeps calling tools gives up after this many requests (about 2.4 s), well after the 750 ms forced exit. */
const MAX_REQUESTS = 60;

function reply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) {
	const message: AssistantMessage = {
		role: "assistant",
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		timestamp: Date.now(),
		stopReason,
		content,
		usage: {
			input: 0,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};

	const stream = new AssistantMessageEventStream();

	setTimeout(() => {
		stream.push({ type: "done", reason: stopReason === "toolUse" ? "toolUse" : "stop", message });
		stream.end(message);
	}, REPLY_DELAY_MS);

	return stream;
}

function call(id: string, name: string, args: ToolCall["arguments"]): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

interface BatchRun {
	requests: TranscriptContext[];
	sessionFile: string;
	parentInbox: string;
	/** The probe file each `write` call of the script writes. */
	probe: string;
	exitCodes: Array<number | string | null | undefined>;
	/** The session's messages after the prompt settled: tool results the model was never asked about are here too. */
	messages: AgentSession["messages"];
}

/** The default first response: a question and a `write` of the probe file. */
function questionAndWrite(probe: string): ToolCall[] {
	return [
		call("ask", "subagent_message", { to: "parent", message: QUESTION, kind: "question" }),
		call("probe-1", "write", { path: probe, content: "written in the batch\n" }),
	];
}

/**
 * Run one prompt of a background child whose model first sends `first(probe)`
 * in one response (by default `[question, write probe]`), then answers each
 * later request with `next(requests)`. `parentPid` is the child's
 * PI_SUBAGENT_PARENT_PID.
 */
async function runBatch(
	t: TestContext,
	parentPid: string,
	next: (requests: number, exited: boolean) => ReturnType<typeof reply>,
	onStart: (run: BatchRun) => void = () => {},
	first: (probe: string) => ToolCall[] = questionAndWrite,
): Promise<BatchRun> {
	const dir = await mkdtemp(join(tmpdir(), "pi-question-batch-"));
	let live: AgentSession | undefined;

	// One hook, so the folder goes only after the session stopped writing into it.
	t.after(async () => {
		await live?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		live?.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	const sessionFile = join(dir, "scout.jsonl");
	const parentInbox = inboxPathForSession(join(dir, "parent.jsonl"));
	const probe = join(dir, "probe.txt");
	const run: BatchRun = { requests: [], sessionFile, parentInbox, probe, exitCodes: [], messages: [] };

	const env = {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_PARENT_INBOX: parentInbox,
		PI_SUBAGENT_PARENT_PID: parentPid,
		PI_SUBAGENT_PARENT_AGENT: "",
		PI_SUBAGENT_NAME: "scout",
		PI_SUBAGENT_AGENT: "worker",
		PI_DENY_TOOLS: "subagent,subagent_resume,subagent_wait,subagent_kill,subagent_status",
	};

	const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	t.after(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in question batch tests");
	});
	t.mock.method(process, "exit", (code?: number | string | null) => {
		run.exitCodes.push(code);
	});

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false },
		retry: { enabled: false },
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
			subagentDoneExtension,
			(pi) => {
				pi.registerProvider("offline", {
					api: MODEL.api,
					baseUrl: MODEL.baseUrl,
					apiKey: "offline-key",
					models: [MODEL],
					streamSimple(_model, context) {
						run.requests.push(context);

						if (run.requests.length === 1) return reply(first(probe), "toolUse");

						return next(run.requests.length, run.exitCodes.length > 0);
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
		model: MODEL,
		thinkingLevel: "off",
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	live = session;
	await session.bindExtensions({ mode: "print" });
	onStart(run);
	await session.prompt("Import the tables.");
	run.messages = session.messages;

	return run;
}

function resultText(
	request: { messages: ReadonlyArray<AgentSession["messages"][number]> } | undefined,
	toolCallId: string,
): string {
	const message = request?.messages.find((entry) => entry.role === "toolResult" && entry.toolCallId === toolCallId);

	return message?.role === "toolResult"
		? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
		: "";
}

/** Wait on real timers until `done` holds, or fail after `ms`. */
async function waitUntil(done: () => boolean, ms: number, what: string): Promise<void> {
	const deadline = Date.now() + ms;

	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

void describe("a question batched with another tool in a real Pi session (ADR 0006, Questions)", () => {
	void it("ask and end: the batch's other tool keeps the loop going, and the forced exit ends the run", async (t) => {
		// A model that keeps calling tools until the process exits.
		const run = await runBatch(t, exitedPid(), (requests, exited) =>
			exited || requests > MAX_REQUESTS
				? reply([{ type: "text", text: "Stopped." }], "stop")
				: reply([call(`probe-${requests}`, "write", { path: join(tmpdir(), "unused"), content: "" })], "toolUse"),
		);

		assert.match(
			resultText(run.requests[1], "ask"),
			/^Your parent cannot answer while you run \(your parent has no running process\)\./,
		);
		assert.equal(readFileSync(run.probe, "utf8"), "written in the batch\n", "the batch's other tool ran");
		assert.ok(run.requests.length > 2, "terminate alone did not end the loop: the model was asked again");
		assert.deepEqual(run.exitCodes, [0], "the forced exit ended the run");
		assert.equal(sidecar(run.sessionFile)?.type, "ping");
		assert.equal(sidecar(run.sessionFile)?.message, QUESTION);
	});

	void it("live: the batch's other tool runs, the run goes on, and the question still open at the end decides the outcome", async (t) => {
		let parent: ReturnType<typeof setInterval> | undefined;
		t.after(() => clearInterval(parent));

		const run = await runBatch(
			t,
			String(process.pid),
			() => reply([{ type: "text", text: "Imported 40 tables; the schema table waits for the answer." }], "stop"),
			(started) => {
				// The parent's receiver, faked: it accepts every letter.
				parent = setInterval(() => answerLetters(started.parentInbox, "accepted", "idle"), 5);
			},
		);

		assert.match(resultText(run.requests[1], "ask"), /^Accepted by parent \(idle\)\. .*Your question is open/);
		assert.equal(readFileSync(run.probe, "utf8"), "written in the batch\n");
		assert.equal(run.requests.length, 2, "the model got both results and ended its turn");
		await waitUntil(() => existsSync(`${run.sessionFile}.exit`), 2000, "the outcome at settle");
		const outcome = sidecar(run.sessionFile);
		assert.equal(outcome?.type, "ping");
		assert.equal(
			outcome?.message,
			`${QUESTION}\n\nLast report before the run ended:\nImported 40 tables; the schema table waits for the answer.`,
		);
		// No forced exit on the live path.
		await new Promise((resolve) => setTimeout(resolve, 800));
		assert.deepEqual(run.exitCodes, []);
	});

	// Found in a live run: the wait started while the question was reserved, and the drop never released it, so the
	// run blocked until the reply deadline (600 s by default).
	void it(
		"a dropped question releases the wait batched with it at once: the run goes on with the drop's reason",
		{ timeout: 10_000 },
		async (t) => {
			let parent: ReturnType<typeof setInterval> | undefined;
			t.after(() => clearInterval(parent));

			const run = await runBatch(
				t,
				String(process.pid),
				() => reply([{ type: "text", text: "The parent dropped the question." }], "stop"),
				(started) => {
					// The parent's receiver, faked: it drops every letter for an intake rule.
					parent = setInterval(
						() => answerLetters(started.parentInbox, "dropped", "its reply_to is not a message id"),
						5,
					);
				},
				() => [
					call("ask", "subagent_message", { to: "parent", message: QUESTION, kind: "question" }),
					call("wait", "subagent_wait_answer", {}),
				],
			);

			assert.equal(resultText(run.requests[1], "ask"), "Dropped by parent: its reply_to is not a message id.");
			assert.match(
				resultText(run.requests[1], "wait"),
				/^Your question m-[0-9a-f]{8} was not delivered, so no answer will come: the subagent_message result that asked it says why. Go on with your task.$/,
			);
			assert.equal(run.requests.length, 2, "the model got both results and ended its turn");
			// Past the 750 ms forced exit of an ask-and-end question: neither an outcome nor an exit came.
			await new Promise((resolve) => setTimeout(resolve, 800));
			assert.equal(sidecar(run.sessionFile), undefined, "nothing was open at the end: no needs input");
			assert.deepEqual(run.exitCodes, [], "no forced exit");
		},
	);

	void it(
		"a declined question ends the run as needs input, also with a wait batched with it",
		{ timeout: 10_000 },
		async (t) => {
			let parent: ReturnType<typeof setInterval> | undefined;
			t.after(() => clearInterval(parent));

			const run = await runBatch(
				t,
				String(process.pid),
				(requests, exited) =>
					exited || requests > MAX_REQUESTS
						? reply([{ type: "text", text: "Stopped." }], "stop")
						: reply([call(`probe-${requests}`, "write", { path: join(tmpdir(), "unused"), content: "" })], "toolUse"),
				(started) => {
					parent = setInterval(
						() => answerLetters(started.parentInbox, "declined", "your parent waits for your result"),
						5,
					);
				},
				() => [
					call("ask", "subagent_message", { to: "parent", message: QUESTION, kind: "question" }),
					call("wait", "subagent_wait_answer", {}),
				],
			);

			assert.match(
				resultText(run, "ask"),
				/^Your parent cannot answer while you run \(your parent waits for your result\)\./,
			);
			assert.match(
				resultText(run, "wait"),
				/^Your question m-[0-9a-f]{8} is no longer open: your run is ending with it as "needs input"\. Make no more tool calls\.$/,
			);
			assert.equal(run.requests.length, 1, "both calls of the batch terminate: the model is not asked again");
			// The prompt settles before the 750 ms forced exit, which a real process would not outlive.
			await new Promise((resolve) => setTimeout(resolve, 800));
			assert.deepEqual(run.exitCodes, [0], "the forced exit ends the run");
			assert.equal(sidecar(run.sessionFile)?.type, "ping");
			assert.equal(sidecar(run.sessionFile)?.message, QUESTION);
		},
	);

	// Found in review: a parent busy past the 2 s receipt wait (a compaction) left the question queued, and nothing
	// read its later receipt, so a running wait blocked until the reply deadline.
	void it(
		"a late receipt decides a queued question while the wait runs: a decline ends the run as needs input",
		{ timeout: 15_000 },
		async (t) => {
			let parent: ReturnType<typeof setTimeout> | undefined;
			t.after(() => clearTimeout(parent));

			const run = await runBatch(
				t,
				String(process.pid),
				(requests, exited) =>
					exited || requests > MAX_REQUESTS
						? reply([{ type: "text", text: "Stopped." }], "stop")
						: reply([call(`probe-${requests}`, "write", { path: join(tmpdir(), "unused"), content: "" })], "toolUse"),
				(started) => {
					// The parent takes the letter only after the sender's 2 s receipt wait, then declines it.
					parent = setTimeout(
						() => answerLetters(started.parentInbox, "declined", "your parent waits for your result"),
						3000,
					);
				},
				() => [
					call("ask", "subagent_message", { to: "parent", message: QUESTION, kind: "question" }),
					call("wait", "subagent_wait_answer", {}),
				],
			);

			assert.match(resultText(run, "ask"), /^Queued for parent: no receipt yet\./);
			assert.match(
				resultText(run, "wait"),
				/^Your question m-[0-9a-f]{8} is no longer open: your run is ending with it/,
			);
			assert.deepEqual(run.exitCodes, [0], "the forced exit ends the run");
			assert.equal(sidecar(run.sessionFile)?.message, QUESTION);
		},
	);

	void it(
		"a late receipt decides a queued question while the wait runs: an accept keeps it open until the reply",
		{ timeout: 15_000 },
		async (t) => {
			const timers: Array<ReturnType<typeof setTimeout>> = [];
			t.after(() => timers.forEach((timer) => clearTimeout(timer)));
			let questionId: string | undefined;

			const run = await runBatch(
				t,
				String(process.pid),
				() => reply([{ type: "text", text: "Using schema v2." }], "stop"),
				(started) => {
					// The parent takes the letter after the 2 s receipt wait, accepts it, and replies a second later.
					timers.push(
						setTimeout(() => {
							questionId = answerLetters(started.parentInbox, "accepted", "idle")[0];
						}, 3000),
						setTimeout(() => {
							publishLetter(
								{ label: "scout", inbox: inboxPathForSession(started.sessionFile) },
								{ inbox: started.parentInbox, name: "root", agent: "", cwd: tmpdir() },
								{ kind: "note", body: "Use schema v2.", replyTo: questionId },
								createLetterId(),
							);
						}, 4500),
					);
				},
				() => [
					call("ask", "subagent_message", { to: "parent", message: QUESTION, kind: "question" }),
					call("wait", "subagent_wait_answer", {}),
				],
			);

			assert.match(resultText(run, "ask"), /^Queued for parent: no receipt yet\./);
			assert.match(resultText(run, "wait"), new RegExp(`^The answer to your question ${questionId} arrived`));
			assert.equal(run.requests.length, 2);
			await new Promise((resolve) => setTimeout(resolve, 800));
			assert.equal(sidecar(run.sessionFile), undefined, "the answered question decides nothing at the end");
			assert.deepEqual(run.exitCodes, []);
		},
	);

	void it(
		"a late receipt decides a queued question while the wait runs: a plain drop releases it with the reason",
		{ timeout: 15_000 },
		async (t) => {
			let parent: ReturnType<typeof setTimeout> | undefined;
			t.after(() => clearTimeout(parent));

			const run = await runBatch(
				t,
				String(process.pid),
				() => reply([{ type: "text", text: "The parent dropped the question." }], "stop"),
				(started) => {
					parent = setTimeout(
						() => answerLetters(started.parentInbox, "dropped", "its reply_to is not a message id"),
						3000,
					);
				},
				() => [
					call("ask", "subagent_message", { to: "parent", message: QUESTION, kind: "question" }),
					call("wait", "subagent_wait_answer", {}),
				],
			);

			assert.match(
				resultText(run, "wait"),
				/^Your question m-[0-9a-f]{8} was not delivered, so no answer will come: Dropped by parent: its reply_to is not a message id\. Go on with your task\.$/,
			);
			assert.equal(run.requests.length, 2);
			await new Promise((resolve) => setTimeout(resolve, 800));
			assert.equal(sidecar(run.sessionFile), undefined, "nothing was open at the end");
			assert.deepEqual(run.exitCodes, []);
		},
	);

	// Pi runs the calls of one response in parallel: the question must be reserved before either call awaits anything.
	void it("two questions in one batch: one goes out and stays open, the other is refused naming it", async (t) => {
		let parent: ReturnType<typeof setInterval> | undefined;
		t.after(() => clearInterval(parent));
		const sent: string[] = [];
		const questions = [QUESTION, "And which table holds the users?"];

		const run = await runBatch(
			t,
			String(process.pid),
			() => reply([{ type: "text", text: "Waiting for the answers." }], "stop"),
			(started) => {
				parent = setInterval(() => sent.push(...answerLetters(started.parentInbox, "accepted", "idle")), 5);
			},
			() =>
				questions.map((message, index) =>
					call(`ask-${index}`, "subagent_message", { to: "parent", message, kind: "question" }),
				),
		);

		const texts = questions.map((_message, index) => resultText(run.requests[1], `ask-${index}`));
		const open = texts.findIndex((text) => text.startsWith("Accepted by parent (idle)."));
		assert.notEqual(open, -1, texts.join("\n"));
		const id = /Message id: (m-[0-9a-f]{8})\./.exec(texts[open])?.[1];
		assert.match(texts[1 - open], new RegExp(`Refused: your question ${id} to your parent is still open`));
		assert.deepEqual(sent, [id], "only the open question was written");
		await waitUntil(() => existsSync(`${run.sessionFile}.exit`), 2000, "the outcome at settle");
		assert.ok(
			readJsonString(sidecar(run.sessionFile)?.message)?.startsWith(questions[open]),
			"the open question decides the outcome",
		);
	});
});
