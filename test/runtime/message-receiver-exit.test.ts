import { execFile } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assert, createTestDir, describe, it } from "../support/index.ts";

const run = promisify(execFile);

const RECEIVER_MODULE = fileURLToPath(new URL("../../src/runtime/message-receiver.ts", import.meta.url));

/**
 * Pi's print mode returns without `process.exit` (AGENTS.md), so the process
 * ends only when no live handle remains. The receiver's default poll interval
 * (1 s) is shorter than this limit: a referenced poll timer or watcher would
 * keep the process alive until the limit kills it.
 */
const EXIT_LIMIT_MS = 5000;

/** A process that installs the real receiver, starts a print-mode session, optionally shuts it down, then returns. */
const CHILD_SCRIPT = `
const { installMessageReceiver } = await import(process.env.RECEIVER_MODULE);
const handlers = new Map();
const pi = {
	on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	sendMessage: () => {},
};
installMessageReceiver(pi, { PI_SUBAGENT_SESSION: process.env.SESSION_FILE, PI_SUBAGENT_PARENT_INBOX: "/p.jsonl.inbox" });
// Pi's context always has a session manager with a session id, entries and a projection; a no-session child's has no file.
const ctx = { mode: "print", hasUI: false, cwd: "/", isIdle: () => true, sessionManager: { getSessionId: () => "no-session-child", getSessionFile: () => undefined, getEntries: () => [], buildSessionProjection: () => ({ entries: [], messages: [] }) } };
for (const handler of handlers.get("session_start")) handler({ type: "session_start", reason: "startup" }, ctx);
if (process.env.SHUTDOWN === "1") for (const handler of handlers.get("session_shutdown")) handler({ type: "session_shutdown", reason: "quit" }, ctx);
console.log("receiver installed");
`;

async function runPrintChild(shutdown: boolean): Promise<string> {
	const sessionFile = join(createTestDir(), "child.jsonl");

	const { stdout } = await run(process.execPath, ["--input-type=module", "-e", CHILD_SCRIPT], {
		env: { ...process.env, RECEIVER_MODULE, SESSION_FILE: sessionFile, SHUTDOWN: shutdown ? "1" : "0" },
		timeout: EXIT_LIMIT_MS,
	});

	return stdout;
}

void describe("a print-mode child with the message receiver still exits (regression)", () => {
	void it("exits after session shutdown", async () => {
		assert.match(await runPrintChild(true), /receiver installed/);
	});

	void it("exits even when shutdown never runs, because every handle is unref'd", async () => {
		assert.match(await runPrintChild(false), /receiver installed/);
	});
});
