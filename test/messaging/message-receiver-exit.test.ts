import { execFile } from "node:child_process";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assert, createTestDir, describe, it } from "../support/index.ts";

const run = promisify(execFile);

const RECEIVER_MODULE = fileURLToPath(new URL("../../src/messaging/message-receiver.ts", import.meta.url));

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
console.log("receiver installed");
`;

async function runPrintChild(t: TestContext) {
	const sessionFile = join(createTestDir(), "child.jsonl");

	const { stdout } = await run(process.execPath, ["--input-type=module", "-e", CHILD_SCRIPT], {
		env: { ...process.env, RECEIVER_MODULE, SESSION_FILE: sessionFile },
		signal: t.signal,
	});

	return stdout;
}

void describe("a print-mode child with the message receiver still exits (regression)", () => {
	void it("exits even when shutdown never runs, because every handle is unref'd", async (t) => {
		assert.match(await runPrintChild(t), /receiver installed/);
	});
});
