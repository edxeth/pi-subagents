import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inboxPathForSession } from "../../src/session/inbox.ts";
import { isJsonObject, type JsonObject, parseJson } from "../../src/session/session-json.ts";
import { createTestDir } from "./fixture-kit.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..");

const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");

const CHILD_EXTENSION = join(repoRoot, "src", "tools", "subagent-done.ts");

const EVENT_STREAM = join(repoRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "utils", "event-stream.js");

export const WAIT_QUESTION = "Which schema version does the import use: v1 or v2?";

export const FINAL_REPORT = "Imported the tables with the answered schema version.";

const SECOND_QUESTION = "Which table do I import first: users or orders?";

export const INTERIM_REPORT = "The schema version is settled; the import order comes next.";

export const CUTOFF_NOTE = "Reminder: the orders table has a foreign key to users.";

function cutoffLetterSource() {
	return `import { createLetterId, inboxPathForSession, writeLetter } from ${JSON.stringify(join(repoRoot, "src", "session", "inbox.ts"))};

export default function (pi) {
	let written = false;

	// Registered before the child extension's handler: the letter is pending when the closing cutoff drains the inbox.
	pi.on("agent_before_settle", () => {
		if (written) return;
		written = true;
		writeLetter(inboxPathForSession(process.env.PI_SUBAGENT_SESSION), {
			id: createLetterId(),
			kind: "note",
			body: ${JSON.stringify(CUTOFF_NOTE)},
			replyTo: undefined,
			sentAt: Date.now(),
			from: { inbox: process.env.PI_SUBAGENT_PARENT_INBOX, name: "root", agent: "", cwd: process.cwd() },
		});
	});
}
`;
}

function providerSource(requestLog: string, waitLog: string, waits: number, askAgainAfterCutoff: boolean) {
	return `import { appendFileSync } from "node:fs";
import { AssistantMessageEventStream } from ${JSON.stringify(EVENT_STREAM)};

const MODEL = {
	id: "offline", name: "Offline fixture", provider: "offline", api: "anthropic-messages",
	baseUrl: "https://invalid.example", reasoning: false, input: ["text"], contextWindow: 1000000, maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function reply(content, stopReason) {
	const message = {
		role: "assistant", api: MODEL.api, provider: MODEL.provider, model: MODEL.id, timestamp: Date.now(), stopReason, content,
		usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
	const stream = new AssistantMessageEventStream();
	setTimeout(() => {
		stream.push({ type: "done", reason: stopReason === "toolUse" ? "toolUse" : "stop", message });
		stream.end(message);
	}, 10);
	return stream;
}

function ask(id, message) {
	return reply([{ type: "toolCall", id, name: "subagent_message", arguments: { to: "parent", kind: "question", message } }], "toolUse");
}

function wait(id) {
	return reply([{ type: "toolCall", id, name: "subagent_wait_answer", arguments: {} }], "toolUse");
}

let requests = 0;

export default function (pi) {
	pi.on("tool_execution_start", (event) => {
		if (event.toolName === "subagent_wait_answer") appendFileSync(${JSON.stringify(waitLog)}, event.toolCallId + "\\n");
	});
	pi.registerProvider("offline", {
		api: MODEL.api, baseUrl: MODEL.baseUrl, apiKey: "offline-key", models: [MODEL],
		streamSimple(_model, context) {
			requests += 1;
			appendFileSync(${JSON.stringify(requestLog)}, JSON.stringify(context.messages) + "\\n");
			if (requests === 1) return ask("ask", ${JSON.stringify(WAIT_QUESTION)});
			if (${askAgainAfterCutoff}) {
				// Ask, wait, an interim report that ends the turn (the closing cutoff), then ask and wait again in the added request.
				if (requests === 2) return wait("wait2");
				if (requests === 3) return reply([{ type: "text", text: ${JSON.stringify(INTERIM_REPORT)} }], "stop");
				if (requests === 4) return ask("ask4", ${JSON.stringify(SECOND_QUESTION)});
				if (requests === 5) return wait("wait5");
				return reply([{ type: "text", text: ${JSON.stringify(FINAL_REPORT)} }], "stop");
			}
			if (requests <= 1 + ${waits}) return wait("wait" + requests);
			return reply([{ type: "text", text: ${JSON.stringify(FINAL_REPORT)} }], "stop");
		},
	});
}
`;
}

export interface WaitChild {
	process: ChildProcess;
	sessionFile: string;
	parentInbox: string;
	startedAt: number;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
	requests(): string[];
	waitsStarted(): string[];
	sidecar(): JsonObject | undefined;
	stdout(): string;
	stderr(): string;
}

export interface WaitChildOptions {
	autoExit?: boolean;
	waits?: number;
	parentPid?: number;
	steeringMode?: "all" | "one-at-a-time";
	askAgainAfterCutoff?: boolean;
	idleTimeoutSeconds?: number;
	detached?: boolean;
}

export function startWaitChild(replyDeadlineSeconds: number, options: WaitChildOptions = {}) {
	const dir = createTestDir();
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });

	if (options.steeringMode)
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ steeringMode: options.steeringMode }));
	const requestLog = join(dir, "requests.jsonl");
	const waitLog = join(dir, "waits.log");
	const provider = join(dir, "offline-provider.mjs");
	writeFileSync(
		provider,
		providerSource(requestLog, waitLog, options.waits ?? 1, options.askAgainAfterCutoff === true),
	);
	const cutoffLetter = join(dir, "cutoff-letter.mjs");

	if (options.askAgainAfterCutoff) writeFileSync(cutoffLetter, cutoffLetterSource());
	const sessionFile = join(dir, "scout.jsonl");
	const parentInbox = inboxPathForSession(join(dir, "parent.jsonl"));
	mkdirSync(parentInbox, { recursive: true, mode: 0o700 });

	const env: NodeJS.ProcessEnv = { ...process.env };

	for (const key of Object.keys(env)) if (key.startsWith("PI_SUBAGENT_")) delete env[key];

	const startedAt = Date.now();

	if (options.idleTimeoutSeconds !== undefined) {
		env.PI_SUBAGENT_IDLE_TIMEOUT = String(options.idleTimeoutSeconds);
		env.PI_SUBAGENT_TIMEOUT_STARTED_AT = String(startedAt);
	}

	Object.assign(env, {
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_SUBAGENT_AUTO_EXIT: options.autoExit ? "1" : "0",
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_PARENT_INBOX: parentInbox,
		PI_SUBAGENT_PARENT_PID: String(options.parentPid ?? process.pid),
		PI_SUBAGENT_PARENT_AGENT: "",
		PI_SUBAGENT_NAME: "scout",
		PI_SUBAGENT_AGENT: "worker",
		PI_SUBAGENT_REPLY_DEADLINE: String(replyDeadlineSeconds),
		PI_DENY_TOOLS: "subagent,subagent_resume,subagent_wait,subagent_kill,subagent_status",
	});

	const child = spawn(
		process.execPath,
		[
			PI_CLI,
			"-p",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			...(options.askAgainAfterCutoff ? ["-e", cutoffLetter] : []),
			"-e",
			CHILD_EXTENSION,
			"-e",
			provider,
			"--model",
			"offline/offline",
			"--session",
			sessionFile,
			"Import the tables.",
		],
		{ cwd: dir, env, stdio: ["ignore", "pipe", "pipe"], detached: options.detached ?? false },
	);

	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
	child.stderr?.on("data", (chunk) => (stderr += String(chunk)));

	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((done) => {
		child.once("exit", (code, signal) => done({ code, signal, at: Date.now() }));
	});

	return {
		process: child,
		sessionFile,
		parentInbox,
		startedAt,
		exited,
		requests: () => (existsSync(requestLog) ? readFileSync(requestLog, "utf8").trim().split("\n").filter(Boolean) : []),
		waitsStarted: () => (existsSync(waitLog) ? readFileSync(waitLog, "utf8").trim().split("\n").filter(Boolean) : []),
		sidecar() {
			const path = `${sessionFile}.exit`;
			const value = existsSync(path) ? parseJson(readFileSync(path, "utf8")) : undefined;

			return isJsonObject(value) ? value : undefined;
		},
		stdout: () => stdout,
		stderr: () => stderr,
	};
}
