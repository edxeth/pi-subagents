import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	isJsonObject,
	type JsonValue,
	parseJson,
	readJsonObject,
	readJsonString,
} from "../../src/session/session-json.ts";
import { createTestDir } from "./fixtures.ts";

/**
 * A real `pi -p` parent process for the durable turn of ticket 15 (ADR 0006,
 * "Delivery by receiver state"): Pi's own CLI in print mode with this
 * checkout's extension (`src/index.ts`) and an offline provider that scripts
 * the parent's model. The parent launches one background child, `scout`,
 * which is a real `pi -p` child process of the parent's own Pi (the child
 * extension of this checkout and a second offline provider, named by the
 * agent's `extensions:` list). No model runs anywhere.
 *
 * The parent's model: the first request calls `subagent` for `scout`; a
 * request whose newest message carries a child's question answers it with
 * `subagent_message` (`reply_to` the question) after `ANSWER_DELAY_MS`; every other request ends the
 * turn with a text. The child's model follows its `ChildScript`.
 */

const repoRoot = resolve(import.meta.dirname, "..", "..");

const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");

const PARENT_EXTENSION = join(repoRoot, "src", "index.ts");

/** A launch loads the child extension first (`getExtensionLaunchArgs`); a watched parent is such a child. */
const CHILD_EXTENSION = join(repoRoot, "src", "tools", "subagent-done.ts");

const EVENT_STREAM = join(repoRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "utils", "event-stream.js");

export const CHILD_REPORT = "Scout mapped the import tables.";

export const CHILD_QUESTION = "Which schema version does the import use: v1 or v2?";

export const PARENT_ANSWER = "Use schema v2.";

/** The parent's model takes this long to answer a question, so the child is in its wait when the answer comes. */
const ANSWER_DELAY_MS = 1500;

/** The parent's text when it ends a turn; the request number follows. */
export const PARENT_TURN_END = "Parent turn ends";

/**
 * What the child's model does:
 * - `report`: waits `CHILD_REPORT_DELAY_MS`, then ends with `CHILD_REPORT`;
 * - `stall`: never answers its first request (until its run is aborted);
 * - `ask`: asks its parent `CHILD_QUESTION`, waits with
 *   `subagent_wait_answer` when the question is open, and ends with
 *   `CHILD_REPORT` plus the newest message it got.
 */
export type ChildScript = "report" | "stall" | "ask";

/** Long enough that the parent reaches its durable turn before the child reports. */
const CHILD_REPORT_DELAY_MS = 1500;

const MODEL_SOURCE = `const MODEL = {
	id: "offline", name: "Offline fixture", provider: "offline", api: "anthropic-messages",
	baseUrl: "https://invalid.example", reasoning: false, input: ["text"], contextWindow: 1000000, maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function message(content, stopReason) {
	return {
		role: "assistant", api: MODEL.api, provider: MODEL.provider, model: MODEL.id, timestamp: Date.now(), stopReason, content,
		usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

function reply(content, stopReason, delayMs = 10) {
	const done = message(content, stopReason);
	const stream = new AssistantMessageEventStream();
	setTimeout(() => {
		stream.push({ type: "done", reason: stopReason === "toolUse" ? "toolUse" : "stop", message: done });
		stream.end(done);
	}, delayMs);
	return stream;
}

function textOf(message) {
	if (typeof message?.content === "string") return message.content;
	return (message?.content ?? []).map((part) => part.text ?? "").join("");
}
`;

function header(requestLog: string): string {
	return `import { appendFileSync, writeFileSync } from "node:fs";
import { AssistantMessageEventStream } from ${JSON.stringify(EVENT_STREAM)};
${MODEL_SOURCE}
const REQUEST_LOG = ${JSON.stringify(requestLog)};
let requests = 0;
`;
}

function parentProviderSource(requestLog: string): string {
	return `${header(requestLog)}
export default function (pi) {
	pi.registerProvider("offline", {
		api: MODEL.api, baseUrl: MODEL.baseUrl, apiKey: "offline-key", models: [MODEL],
		streamSimple(_model, context) {
			requests += 1;
			appendFileSync(REQUEST_LOG, JSON.stringify(context.messages) + "\\n");
			if (requests === 1) {
				return reply([{ type: "toolCall", id: "launch", name: "subagent", arguments: { agent: "scout", name: "import-scout", title: "Import table map", task: "Map the import tables." } }], "toolUse");
			}
			const question = /Answer with subagent_message \\(to "([^"]+)", reply_to "([^"]+)"\\)/.exec(textOf(context.messages.at(-1)));
			if (question) {
				return reply([{ type: "toolCall", id: "answer-" + requests, name: "subagent_message", arguments: { to: question[1], reply_to: question[2], message: ${JSON.stringify(PARENT_ANSWER)} } }], "toolUse", ${ANSWER_DELAY_MS});
			}
			return reply([{ type: "text", text: ${JSON.stringify(PARENT_TURN_END)} + " " + requests }], "stop");
		},
	});
}
`;
}

function childProviderSource(requestLog: string, pidFile: string, script: ChildScript): string {
	return `${header(requestLog)}
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));

function stall(signal) {
	const stream = new AssistantMessageEventStream();
	// A pending model call holds no handle; this one keeps the process alive as a real request would.
	const alive = setInterval(() => {}, 1000);
	signal?.addEventListener("abort", () => {
		clearInterval(alive);
		const aborted = message([], "aborted");
		stream.push({ type: "error", reason: "aborted", error: aborted });
		stream.end(aborted);
	});
	return stream;
}

export default function (pi) {
	pi.registerProvider("offline", {
		api: MODEL.api, baseUrl: MODEL.baseUrl, apiKey: "offline-key", models: [MODEL],
		streamSimple(_model, context, options) {
			requests += 1;
			appendFileSync(REQUEST_LOG, JSON.stringify(context.messages) + "\\n");
			const script = ${JSON.stringify(script)};
			if (script === "stall") return stall(options?.signal);
			if (script === "report") return reply([{ type: "text", text: ${JSON.stringify(CHILD_REPORT)} }], "stop", ${CHILD_REPORT_DELAY_MS});
			if (requests === 1) {
				return reply([{ type: "toolCall", id: "ask", name: "subagent_message", arguments: { to: "parent", kind: "question", message: ${JSON.stringify(CHILD_QUESTION)} } }], "toolUse");
			}
			const newest = textOf(context.messages.at(-1));
			if (requests === 2 && /Your question is open/.test(newest)) {
				return reply([{ type: "toolCall", id: "wait", name: "subagent_wait_answer", arguments: {} }], "toolUse");
			}
			return reply([{ type: "text", text: ${JSON.stringify(CHILD_REPORT)} + " Last message: " + newest }], "stop");
		},
	});
}
`;
}

export interface ParentRunOptions {
	child: ChildScript;
	/** False sets `PI_SUBAGENT_DISABLE_DURABLE_TURN=1` for the parent (and so for its child). */
	durableTurn: boolean;
	/** The child's `timeout:` in whole seconds; unset for none. */
	childTimeoutSeconds?: number;
	/**
	 * Run the parent as a watched background child of the test: its session file is `PI_SUBAGENT_SESSION`, as
	 * a launch sets it, so the test can watch it with the caller's watcher (`ParentRun.sessionFile`).
	 */
	watched?: boolean;
}

/** The fields of one session entry that the tests read, decoded from Pi's JSONL line. */
export interface SessionEntry {
	type?: string;
	customType?: string;
	timestamp?: string;
	/** The message role of a `message` entry. */
	role?: string;
	toolName?: string;
	/** The text of the entry's content: the string, or the text parts joined. */
	text: string;
}

function contentText(content: JsonValue | undefined): string {
	if (Array.isArray(content))
		return content.map((part) => (isJsonObject(part) ? (readJsonString(part.text) ?? "") : "")).join("");

	return readJsonString(content) ?? "";
}

function readEntry(line: JsonValue): SessionEntry {
	const entry = readJsonObject(line);
	const message = readJsonObject(entry.message);

	return {
		type: readJsonString(entry.type),
		customType: readJsonString(entry.customType),
		timestamp: readJsonString(entry.timestamp),
		role: readJsonString(message.role),
		toolName: readJsonString(message.toolName),
		text: contentText(entry.message === undefined ? entry.content : message.content),
	};
}

export interface ParentRun {
	process: ChildProcess;
	/** Resolves with the exit code and signal, and when it came. */
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
	/** The parent's model requests so far (the JSON text of each request's messages). */
	parentRequests(): string[];
	/** The child's model requests so far. */
	childRequests(): string[];
	/** The child's process id once its provider loaded. */
	childPid(): number | undefined;
	/** The parent's session file when it runs `watched`. */
	sessionFile: string | undefined;
	/** The child's session file once the parent launched it, when the parent runs `watched`. */
	childSessionFile(): string | undefined;
	/** The parent's session entries. */
	parentEntries(): SessionEntry[];
	stdout(): string;
	stderr(): string;
}

function readLines(path: string): string[] {
	return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

function sessionFiles(dir: string): string[] {
	return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".jsonl")) : [];
}

function writeScoutAgent(agentsDir: string, childProvider: string, timeoutSeconds: number | undefined): void {
	const lines = [
		"---",
		"name: scout",
		"description: Maps the import tables.",
		"mode: background",
		"model: offline/offline",
		`extensions: ${childProvider}`,
		"skills: none",
		...(timeoutSeconds === undefined ? [] : [`timeout: ${timeoutSeconds}`]),
		"---",
		"",
		"Map what you are asked to map.",
	];

	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, "scout.md"), lines.join("\n"));
}

/** Start the parent: `pi -p` with one prompt, which launches `scout`. */
export function startBackgroundParent(options: ParentRunOptions): ParentRun {
	const dir = createTestDir();
	const agentDir = join(dir, "agent");
	const parentLog = join(dir, "parent-requests.jsonl");
	const childLog = join(dir, "child-requests.jsonl");
	const childPidFile = join(dir, "child.pid");
	const parentProvider = join(dir, "parent-provider.mjs");
	const childProvider = join(dir, "child-provider.mjs");
	const sessionDir = join(dir, "sessions");
	writeFileSync(parentProvider, parentProviderSource(parentLog));
	writeFileSync(childProvider, childProviderSource(childLog, childPidFile, options.child));
	writeScoutAgent(join(agentDir, "agents"), childProvider, options.childTimeoutSeconds);

	const env: NodeJS.ProcessEnv = { ...process.env };

	// Nothing of an enclosing subagent may leak into the fixture parent.
	for (const key of Object.keys(env)) if (key.startsWith("PI_SUBAGENT_")) delete env[key];

	Object.assign(env, {
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_ARTIFACT_PROJECT_ROOT: join(dir, "artifacts"),
	});

	if (!options.durableTurn) env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";

	const sessionFile = options.watched ? join(sessionDir, "watched-parent.jsonl") : undefined;

	if (sessionFile) env.PI_SUBAGENT_SESSION = sessionFile;

	const parent = spawn(
		process.execPath,
		[
			PI_CLI,
			"-p",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			...(sessionFile ? ["-e", CHILD_EXTENSION] : []),
			"-e",
			PARENT_EXTENSION,
			"-e",
			parentProvider,
			"--model",
			"offline/offline",
			"--session-dir",
			sessionDir,
			...(sessionFile ? ["--session", sessionFile] : []),
			"Delegate the import mapping to scout.",
		],
		{ cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] },
	);

	let stdout = "";
	let stderr = "";
	parent.stdout?.on("data", (chunk) => (stdout += String(chunk)));
	parent.stderr?.on("data", (chunk) => (stderr += String(chunk)));

	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((done) => {
		parent.once("exit", (code, signal) => done({ code, signal, at: Date.now() }));
	});

	return {
		process: parent,
		exited,
		sessionFile,
		parentRequests: () => readLines(parentLog),
		childRequests: () => readLines(childLog),
		childPid() {
			const text = existsSync(childPidFile) ? readFileSync(childPidFile, "utf8").trim() : "";

			return text ? Number(text) : undefined;
		},
		childSessionFile() {
			return sessionFile
				? sessionFiles(sessionDir)
						.map((name) => join(sessionDir, name))
						.find((file) => file !== sessionFile)
				: undefined;
		},
		parentEntries() {
			// The parent's timestamped session file sorts before its child's, which it creates later.
			const file = sessionFile ?? sessionFiles(sessionDir).map((name) => join(sessionDir, name))[0];

			if (!file) return [];

			return readLines(file).map((line) => readEntry(parseJson(line)));
		},
		stdout: () => stdout,
		stderr: () => stderr,
	};
}
