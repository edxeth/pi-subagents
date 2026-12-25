import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createLetterId, inboxPathForSession, takeMoveReceipt, writeLetter } from "../../src/messaging/inbox.ts";
import { createTestDir } from "./fixture-kit.ts";
import { envWithoutSubagentIdentity } from "./env.ts";
import { eventually } from "./job-waits.ts";
import { killGroupNamedIn, killStartedGroups } from "./started-processes.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..");

const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");

const CHILD_EXTENSION = join(repoRoot, "src", "child", "subagent-done.ts");

const EVENT_STREAM = join(repoRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "utils", "event-stream.js");

export const WENT_ON_REPLY = "WENT ON after the move.";

function fixtureSource(requests: string, command: string) {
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

let requests = 0;

export default function (pi) {
	pi.registerProvider("offline", {
		api: MODEL.api, baseUrl: MODEL.baseUrl, apiKey: "offline-key", models: [MODEL],
		streamSimple(_model, context) {
			requests += 1;
			appendFileSync(${JSON.stringify(requests)}, JSON.stringify(context.messages) + "\\n");
			if (requests === 1) return reply([{ type: "toolCall", id: "call1", name: "bash", arguments: { command: ${JSON.stringify(command)} } }], "toolUse");
			return reply([{ type: "text", text: ${JSON.stringify(WENT_ON_REPLY)} }], "stop");
		},
	});
}
`;
}

function lines(path: string) {
	return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

export function startBackgroundMoveChild() {
	const dir = createTestDir();
	const agentDir = join(dir, "agent");

	mkdirSync(agentDir, { recursive: true });
	const sessionFile = join(dir, "scout.jsonl");
	const parentInbox = inboxPathForSession(join(dir, "parent.jsonl"));

	mkdirSync(parentInbox, { recursive: true, mode: 0o700 });
	const requests = join(dir, "requests.jsonl");
	const fixture = join(dir, "move-fixture.mjs");
	const command = "echo $$ > shell.pid; touch started; while [ ! -f release ]; do sleep 0.05; done; echo finished";

	writeFileSync(fixture, fixtureSource(requests, command));
	const env = envWithoutSubagentIdentity();

	Object.assign(env, {
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_JOB_LOG_TEMP_ROOT: join(dir, "job-logs"),
		PI_SUBAGENT_AUTO_EXIT: "1",
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_PARENT_INBOX: parentInbox,
		PI_SUBAGENT_PARENT_PID: String(process.pid),
		PI_SUBAGENT_PARENT_AGENT: "",
		PI_SUBAGENT_NAME: "scout",
		PI_SUBAGENT_AGENT: "scout",
		PI_DENY_TOOLS: "subagent,subagent_resume,subagent_wait,subagent_kill,subagent_status",
	});
	mkdirSync(join(dir, "job-logs"), { mode: 0o700 });
	killGroupNamedIn(join(dir, "shell.pid"));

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
			"-e",
			fixture,
			"--model",
			"offline/offline",
			"--session",
			sessionFile,
			"Run the long build.",
		],
		{ cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] },
	);

	let stderr = "";

	child.stderr?.on("data", (chunk) => (stderr += String(chunk)));

	const exited = new Promise<{ code: number | null; at: number }>((done) => {
		child.once("exit", (code) => done({ code, at: Date.now() }));
	});

	const hasExited = () => child.exitCode !== null || child.signalCode !== null;

	const shows = async (condition: () => boolean, what: string) => {
		await eventually(() => {
			const ended = hasExited();

			if (condition()) return true;

			if (ended) throw new Error(`the child ended before ${what}: ${stderr}`);

			return false;
		}, what);
	};

	const inbox = inboxPathForSession(sessionFile);

	return {
		sessionFile,
		inbox,
		sendBackground() {
			const id = createLetterId();

			writeLetter(inbox, {
				id,
				kind: "background",
				body: "",
				replyTo: undefined,
				sentAt: Date.now(),
				from: { inbox: parentInbox, name: "root", agent: "", cwd: "/repo" },
			});

			return id;
		},
		takeMoveReceipt: (id: string) => takeMoveReceipt(inbox, id),
		parentInbox,
		exited,
		shows,
		started: () => existsSync(join(dir, "started")),
		release: () => writeFileSync(join(dir, "release"), ""),
		end() {
			child.kill("SIGKILL");
			killStartedGroups();
		},
		requests: () => lines(requests),
		sessionLines: () => lines(sessionFile),
		stderr: () => stderr,
	};
}
