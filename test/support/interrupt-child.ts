import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inboxPathForSession } from "../../src/messaging/inbox.ts";
import { isJsonObject, parseJson, readJsonBoolean } from "../../src/session/session-json.ts";
import { createTestDir } from "./fixture-kit.ts";
import { envWithoutSubagentIdentity } from "./env.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..");

const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");

const CHILD_EXTENSION = join(repoRoot, "src", "child", "subagent-done.ts");

const EVENT_STREAM = join(repoRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "utils", "event-stream.js");

export const CONTINUED_REPLY = "CONTINUED after the interrupt.";

export type StallCall = "top-level" | "codemode";

export interface InterruptChildOptions {
	call: StallCall;
	ignoresAbort?: boolean;
	observation?: false;
}

function fixtureSource(
	files: { requests: string; stalled: string; release: string; settles: string; marker: string },
	options: InterruptChildOptions,
) {
	const firstCall =
		options.call === "codemode"
			? '{ type: "toolCall", id: "call1", name: "codemode", arguments: { code: "const r = await tools.stall({});\\nreturn r;" } }'
			: '{ type: "toolCall", id: "call1", name: "stall", arguments: { reason: "wait for the build" } }';

	return `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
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

let requests = 0;

export default function (pi) {
	pi.registerTool({
		name: "stall",
		label: "Stall",
		description: "Waits until stopped.",
		parameters: { type: "object", properties: { reason: { type: "string" } }, additionalProperties: false },
		execute(_id, _params, signal) {
			writeFileSync(${JSON.stringify(files.stalled)}, String(Date.now()));
			return new Promise((resolve) => {
				const done = () => {
					clearInterval(poll);
					resolve({ content: [{ type: "text", text: "stall ended" }], details: {} });
				};
				const poll = setInterval(() => {
					if (existsSync(${JSON.stringify(files.release)})) done();
				}, 20);
				if (!${options.ignoresAbort === true}) signal?.addEventListener("abort", done, { once: true });
			});
		},
	});
	pi.on("agent_settled", (event) => {
		appendFileSync(${JSON.stringify(files.settles)}, JSON.stringify({ aborted: event.aborted, marker: existsSync(${JSON.stringify(files.marker)}) }) + "\\n");
	});
	pi.registerProvider("offline", {
		api: MODEL.api, baseUrl: MODEL.baseUrl, apiKey: "offline-key", models: [MODEL],
		streamSimple(_model, context) {
			requests += 1;
			appendFileSync(${JSON.stringify(files.requests)}, JSON.stringify(context.messages) + "\\n");
			if (requests === 1) return reply([${firstCall}], "toolUse");
			return reply([{ type: "text", text: ${JSON.stringify(CONTINUED_REPLY)} }], "stop");
		},
	});
}
`;
}

const STALL_POLL_MS = 20;

async function untilStalled(stalledFile: string, exited: Promise<unknown>, stderr: () => string) {
	let gone = false;
	void exited.then(() => (gone = true));

	while (!existsSync(stalledFile)) {
		if (gone && !existsSync(stalledFile))
			throw new Error(`The interrupt child exited before its stall call started: ${stderr()}`);
		// oxlint-disable-next-line no-await-in-loop -- polling: each check follows the previous delay
		await delay(STALL_POLL_MS);
	}
}

function settleRecord(line: string) {
	const value = parseJson(line);

	return {
		aborted: isJsonObject(value) ? readJsonBoolean(value.aborted) : undefined,
		marker: isJsonObject(value) ? readJsonBoolean(value.marker) : undefined,
	};
}

function lines(path: string) {
	return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

export interface InterruptChild {
	process: ChildProcess;
	sessionFile: string;
	inbox: string;
	parentInbox: string;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	untilStalled(): Promise<void>;
	release(): void;
	requests(): string[];
	settles(): Array<{ aborted: boolean | undefined; marker: boolean | undefined }>;
	stdout(): string;
	stderr(): string;
}

export function startInterruptChild(options: InterruptChildOptions) {
	const dir = createTestDir();
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const sessionFile = join(dir, "scout.jsonl");
	const parentInbox = inboxPathForSession(join(dir, "parent.jsonl"));
	mkdirSync(parentInbox, { recursive: true, mode: 0o700 });

	const files = {
		requests: join(dir, "requests.jsonl"),
		stalled: join(dir, "stalled"),
		release: join(dir, "release"),
		settles: join(dir, "settles.jsonl"),
		marker: `${sessionFile}.durable-wait`,
	};

	const fixture = join(dir, "interrupt-fixture.mjs");
	writeFileSync(fixture, fixtureSource(files, options));

	const env = envWithoutSubagentIdentity();

	Object.assign(env, {
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_SUBAGENT_AUTO_EXIT: "1",
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_PARENT_INBOX: parentInbox,
		PI_SUBAGENT_PARENT_PID: String(process.pid),
		PI_SUBAGENT_PARENT_AGENT: "",
		PI_SUBAGENT_NAME: "scout",
		PI_SUBAGENT_AGENT: "worker",
		PI_DENY_TOOLS: "subagent,subagent_resume,subagent_wait,subagent_kill,subagent_status",
	});

	if (options.observation === false) env.PI_SUBAGENT_DISABLE_OBSERVATION = "1";

	const codemode = options.call === "codemode" ? ["-e", "builtin:codemode", "--tools", "+codemode"] : [];

	const child = spawn(
		process.execPath,
		[
			PI_CLI,
			"-p",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"-e",
			CHILD_EXTENSION,
			...codemode,
			"-e",
			fixture,
			"--model",
			"offline/offline",
			"--session",
			sessionFile,
			"Run the long build check.",
		],
		{ cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] },
	);

	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
	child.stderr?.on("data", (chunk) => (stderr += String(chunk)));

	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
		child.once("exit", (code, signal) => done({ code, signal }));
	});

	const started: InterruptChild = {
		process: child,
		sessionFile,
		inbox: inboxPathForSession(sessionFile),
		parentInbox,
		exited,
		untilStalled: () => untilStalled(files.stalled, exited, () => stderr),
		release: () => writeFileSync(files.release, ""),
		requests: () => lines(files.requests),
		settles: () => lines(files.settles).map(settleRecord),
		stdout: () => stdout,
		stderr: () => stderr,
	};

	return started;
}
