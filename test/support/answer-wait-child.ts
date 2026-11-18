import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inboxPathForSession } from "../../src/session/inbox.ts";
import { isJsonObject, type JsonObject, parseJson } from "../../src/session/session-json.ts";
import { createTestDir } from "./fixture-kit.ts";

/**
 * A real `pi -p` child process for the reply wait of ticket 14 (ADR 0006,
 * "Questions"): Pi's own CLI in print mode, with the child extension of this
 * checkout and an offline provider that scripts the model. The model asks its
 * parent a question, calls `subagent_wait_answer` (`waits` times: once by
 * default; twice when a wait that a parent's request ended is to be repeated),
 * and ends with `FINAL_REPORT` once the last wait returns. With
 * `askAgainAfterCutoff` the model instead ends its turn after the first
 * answer; a fixture extension loaded before the child extension writes a note
 * into the child's inbox in its own `agent_before_settle` handler, so the
 * closing cutoff drains it and adds one more request, in which the model asks
 * a second question and waits again. The test acts as the parent: it answers
 * the receipts in the parent inbox and writes the reply letters. `parentPid`
 * names the process the child takes for its parent's
 * (`PI_SUBAGENT_PARENT_PID`); the test process by default.
 */

const repoRoot = resolve(import.meta.dirname, "..", "..");

const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");

const CHILD_EXTENSION = join(repoRoot, "src", "tools", "subagent-done.ts");

const EVENT_STREAM = join(repoRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "utils", "event-stream.js");

export const WAIT_QUESTION = "Which schema version does the import use: v1 or v2?";

export const FINAL_REPORT = "Imported the tables with the answered schema version.";

const SECOND_QUESTION = "Which table do I import first: users or orders?";

export const INTERIM_REPORT = "The schema version is settled; the import order comes next.";

/** The note the cutoff fixture writes at the first settle boundary, for the closing cutoff to drain. */
export const CUTOFF_NOTE = "Reminder: the orders table has a foreign key to users.";

/** A fixture extension: at the run's first settle boundary, a note from the parent lands in the child's inbox. */
function cutoffLetterSource(): string {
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

/** The scripted model: the question, then `waits` wait calls, then the final report; the request log names each call. */
function providerSource(requestLog: string, waits: number, askAgainAfterCutoff: boolean): string {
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
	/** Epoch ms the parent's budget clock started: `PI_SUBAGENT_TIMEOUT_STARTED_AT` of the child. */
	startedAt: number;
	/** Resolves with the exit code and signal, and when it came. */
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
	/** The model requests so far, as the provider saw their messages (JSON text per request). */
	requests(): string[];
	/** The `.exit` sidecar, or undefined before the child writes it. */
	sidecar(): JsonObject | undefined;
	stdout(): string;
	stderr(): string;
}

export interface WaitChildOptions {
	/** Enable the child auto-exit lifecycle. */
	autoExit?: boolean;
	/** How many times the model calls `subagent_wait_answer` before its final report; 1 by default. */
	waits?: number;
	/** The pid the child takes for its parent's process; the test process by default. */
	parentPid?: number;
	/** Pi's `steeringMode` setting for the child: how many queued steers one model request takes; Pi's default (one) when unset. */
	steeringMode?: "all" | "one-at-a-time";
	/** The model ends its turn after the first answer, then asks and waits again in the request the closing cutoff adds. */
	askAgainAfterCutoff?: boolean;
	/** The child's `PI_SUBAGENT_IDLE_TIMEOUT`: with it, the child stamps its progress and declares its wait. */
	idleTimeoutSeconds?: number;
	/** Spawn the child as its own process group, as the real launch does, so the parent's watcher can probe it. */
	detached?: boolean;
}

/** Start the child; `replyDeadlineSeconds` is its `PI_SUBAGENT_REPLY_DEADLINE`. */
export function startWaitChild(replyDeadlineSeconds: number, options: WaitChildOptions = {}): WaitChild {
	const dir = createTestDir();
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });

	if (options.steeringMode)
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ steeringMode: options.steeringMode }));
	const requestLog = join(dir, "requests.jsonl");
	const provider = join(dir, "offline-provider.mjs");
	writeFileSync(provider, providerSource(requestLog, options.waits ?? 1, options.askAgainAfterCutoff === true));
	const cutoffLetter = join(dir, "cutoff-letter.mjs");

	if (options.askAgainAfterCutoff) writeFileSync(cutoffLetter, cutoffLetterSource());
	const sessionFile = join(dir, "scout.jsonl");
	const parentInbox = inboxPathForSession(join(dir, "parent.jsonl"));
	mkdirSync(parentInbox, { recursive: true, mode: 0o700 });

	const env: NodeJS.ProcessEnv = { ...process.env };

	// Nothing of an enclosing subagent may leak into the fixture child.
	for (const key of Object.keys(env)) if (key.startsWith("PI_SUBAGENT_")) delete env[key];

	const startedAt = Date.now();

	if (options.idleTimeoutSeconds !== undefined) {
		// The parent sets the run's start instant with every budget.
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
			// Before the child extension: its settle handler runs first.
			...(options.askAgainAfterCutoff ? ["-e", cutoffLetter] : []),
			"-e",
			CHILD_EXTENSION,
			"-e",
			provider,
			"--model",
			"offline/offline",
			// As a real launch starts a child (`src/launch/prep.ts`): the transcript is the file the parent named.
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
		sidecar() {
			const path = `${sessionFile}.exit`;
			const value = existsSync(path) ? parseJson(readFileSync(path, "utf8")) : undefined;

			return isJsonObject(value) ? value : undefined;
		},
		stdout: () => stdout,
		stderr: () => stderr,
	};
}
