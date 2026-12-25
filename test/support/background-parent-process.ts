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
import { createTestDir } from "./fixture-kit.ts";
import { envWithoutSubagentIdentity } from "./env.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..");

const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");

const PARENT_EXTENSION = join(repoRoot, "src", "index.ts");

const CHILD_EXTENSION = join(repoRoot, "src", "child", "subagent-done.ts");

const EVENT_STREAM = join(repoRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "utils", "event-stream.js");

export const CHILD_REPORT = "Scout mapped the import tables.";

export const CHILD_QUESTION = "Which schema version does the import use: v1 or v2?";

export const PARENT_ANSWER = "Use schema v2.";

const ANSWER_DELAY_MS = 1500;

export const PARENT_TURN_END = "Parent turn ends";

export const PARENT_INTERIM = "Interim: scout is still mapping.";

export const PARENT_FINAL = "Final: scout mapped the import tables.";

const SLOW_ANSWER_MS = 4000;

const REPORT_QUEUE_MARGIN_MS = 500;

export type StreamPastReport = "mixed-batch" | "opt-out";

export type ChildScript = "report" | "stall" | "ask";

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

function header(requestLog: string) {
	return `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { AssistantMessageEventStream } from ${JSON.stringify(EVENT_STREAM)};
${MODEL_SOURCE}
const REQUEST_LOG = ${JSON.stringify(requestLog)};
let requests = 0;
`;
}

function parentProviderSource(requestLog: string) {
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

function streamingParentProviderSource(
	requestLog: string,
	childPidFile: string,
	notesFile: string,
	streamPastReport: StreamPastReport,
) {
	const launch = {
		type: "toolCall",
		id: "launch",
		name: "subagent",
		arguments: { agent: "scout", name: "import-scout", title: "Import table map", task: "Map the import tables." },
	};

	const read = { type: "toolCall", id: "notes", name: "read", arguments: { path: notesFile } };
	const calls = streamPastReport === "mixed-batch" ? [launch, read] : [launch];

	return `${header(requestLog)}
function childExited() {
	if (!existsSync(${JSON.stringify(childPidFile)})) return false;
	try {
		process.kill(Number(readFileSync(${JSON.stringify(childPidFile)}, "utf8")), 0);
		return false;
	} catch (error) {
		return error.code === "ESRCH";
	}
}

function replyOnceChildExited(content) {
	const done = message(content, "stop");
	const stream = new AssistantMessageEventStream();
	const poll = setInterval(() => {
		if (!childExited()) return;
		clearInterval(poll);
		setTimeout(() => {
			stream.push({ type: "done", reason: "stop", message: done });
			stream.end(done);
		}, ${REPORT_QUEUE_MARGIN_MS});
	}, 50);
	return stream;
}

export default function (pi) {
	pi.registerProvider("offline", {
		api: MODEL.api, baseUrl: MODEL.baseUrl, apiKey: "offline-key", models: [MODEL],
		streamSimple(_model, context) {
			requests += 1;
			appendFileSync(REQUEST_LOG, JSON.stringify(context.messages) + "\\n");
			if (requests === 1) return reply(${JSON.stringify(calls)}, "toolUse");
			if (requests === 2) return replyOnceChildExited([{ type: "text", text: ${JSON.stringify(PARENT_INTERIM)} }]);
			if (textOf(context.messages.at(-1)).includes(${JSON.stringify(CHILD_REPORT)})) {
				return reply([{ type: "text", text: ${JSON.stringify(PARENT_FINAL)} }], "stop", ${SLOW_ANSWER_MS});
			}
			return reply([{ type: "text", text: ${JSON.stringify(PARENT_TURN_END)} + " " + requests }], "stop");
		},
	});
}
`;
}

function signalRecorderSource(signalLog: string | undefined) {
	if (!signalLog) return "";

	return `for (const name of ["SIGTERM", "SIGWINCH"]) process.on(name, () => appendFileSync(${JSON.stringify(signalLog)}, name + "\\n"));
`;
}

function childProviderSource(requestLog: string, pidFile: string, script: ChildScript, signalLog: string | undefined) {
	return `${header(requestLog)}
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
${signalRecorderSource(signalLog)}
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

const IDLE_SAMPLE_MS = 100;

function parentProbeSource(settleLog: string, idleLog: string) {
	return `import { appendFileSync } from "node:fs";
const sampleIdle = () => appendFileSync(${JSON.stringify(idleLog)}, Date.now() + " " + performance.eventLoopUtilization().idle + "\\n");
setInterval(sampleIdle, ${IDLE_SAMPLE_MS}).unref();
process.on("exit", sampleIdle);
export default function (pi) {
	pi.on("agent_before_settle", () => {
		appendFileSync(${JSON.stringify(settleLog)}, "settle\\n");
	});
}
`;
}

export interface ParentRunOptions {
	child: ChildScript;
	durableTurn: boolean;
	childTimeoutSeconds?: number;
	childClosePolicy?: "continue";
	watched?: boolean;
	streamPastReport?: StreamPastReport;
}

export interface SessionEntry {
	type?: string;
	customType?: string;
	timestamp?: string;
	role?: string;
	toolName?: string;
	text: string;
}

function contentText(content: JsonValue | undefined) {
	if (Array.isArray(content))
		return content.map((part) => (isJsonObject(part) ? (readJsonString(part.text) ?? "") : "")).join("");

	return readJsonString(content) ?? "";
}

function readEntry(line: JsonValue) {
	const entry = readJsonObject(line);
	const message = readJsonObject(entry.message);

	const read: SessionEntry = {
		type: readJsonString(entry.type),
		customType: readJsonString(entry.customType),
		timestamp: readJsonString(entry.timestamp),
		role: readJsonString(message.role),
		toolName: readJsonString(message.toolName),
		text: contentText(entry.message === undefined ? entry.content : message.content),
	};

	return read;
}

export interface ParentRun {
	process: ChildProcess;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
	parentRequests(): string[];
	childRequests(): string[];
	childPid(): number | undefined;
	settleBoundaries(): number;
	idleMsSince(at: number): number;
	childSignals(): string[];
	sessionFile: string | undefined;
	childSessionFile(): string | undefined;
	parentEntries(): SessionEntry[];
	stdout(): string;
	stderr(): string;
}

function readLines(path: string) {
	return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

function sessionFiles(dir: string) {
	return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".jsonl")) : [];
}

function writeScoutAgent(
	agentsDir: string,
	childProvider: string,
	timeoutSeconds: number | undefined,
	closePolicy: ParentRunOptions["childClosePolicy"],
) {
	const lines = [
		"---",
		"name: scout",
		"description: Maps the import tables.",
		"mode: background",
		"model: offline/offline",
		`extensions: ${childProvider}`,
		"skills: none",
		...(timeoutSeconds === undefined ? [] : [`timeout: ${timeoutSeconds}`]),
		...(closePolicy === undefined ? [] : [`parent-close-policy: ${closePolicy}`]),
		"---",
		"",
		"Map what you are asked to map.",
	];

	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, "scout.md"), lines.join("\n"));
}

export function startBackgroundParent(options: ParentRunOptions) {
	const dir = createTestDir();
	const agentDir = join(dir, "agent");
	const parentLog = join(dir, "parent-requests.jsonl");
	const childLog = join(dir, "child-requests.jsonl");
	const childPidFile = join(dir, "child.pid");
	const parentProvider = join(dir, "parent-provider.mjs");
	const childProvider = join(dir, "child-provider.mjs");
	const sessionDir = join(dir, "sessions");
	const notesFile = join(dir, "import-notes.txt");
	const parentProbe = join(dir, "parent-probe.mjs");
	const settleLog = join(dir, "settle-boundaries.log");
	const idleLog = join(dir, "parent-idle.log");
	const childSignalLog = options.childClosePolicy === "continue" ? join(dir, "child-signals.log") : undefined;

	if (options.streamPastReport === "mixed-batch") writeFileSync(notesFile, "The import reads three tables.\n");

	writeFileSync(
		parentProvider,
		options.streamPastReport
			? streamingParentProviderSource(parentLog, childPidFile, notesFile, options.streamPastReport)
			: parentProviderSource(parentLog),
	);
	writeFileSync(childProvider, childProviderSource(childLog, childPidFile, options.child, childSignalLog));
	writeFileSync(parentProbe, parentProbeSource(settleLog, idleLog));
	writeScoutAgent(join(agentDir, "agents"), childProvider, options.childTimeoutSeconds, options.childClosePolicy);

	const env = envWithoutSubagentIdentity();

	Object.assign(env, {
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_SUBAGENT_CACHE_DIR: join(dir, "artifacts"),
	});

	if (!options.durableTurn) env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";

	if (options.streamPastReport) env.PI_SUBAGENT_AUTO_EXIT = "1";

	if (options.streamPastReport === "opt-out") env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";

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
			parentProbe,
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
		settleBoundaries: () => readLines(settleLog).length,
		idleMsSince(at: number) {
			const samples = readLines(idleLog).map((line) => line.split(" ").map(Number));
			const before = samples.findLast(([sampledAt]) => sampledAt <= at);
			const last = samples.at(-1);

			if (!before || !last) throw new Error(`The parent recorded no idle time before ${at}.`);

			return last[1] - before[1];
		},
		childSignals: () => (childSignalLog ? readLines(childSignalLog) : []),
		childSessionFile() {
			return sessionFile
				? sessionFiles(sessionDir)
						.map((name) => join(sessionDir, name))
						.find((file) => file !== sessionFile)
				: undefined;
		},
		parentEntries() {
			const file = sessionFile ?? sessionFiles(sessionDir).map((name) => join(sessionDir, name))[0];

			if (!file) return [];

			return readLines(file).map((line) => readEntry(parseJson(line)));
		},
		stdout: () => stdout,
		stderr: () => stderr,
	};
}
