import { execFile } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { inboxPathForSession, listPendingLetters, takeReceipt, writeLetter } from "../../src/session/inbox.ts";
import { getVerifierAttemptSidecarPath } from "../../src/session/verifier-attempt-marker.ts";
import { assert, createTestDir, describe, it, sleep } from "../support/index.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { extensionContext } from "../support/extension-context.ts";
import { letter, PARENT_INBOX, waitFor } from "../support/message-receiver-harness.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../tools/extension-events.ts";

/**
 * ADR 0006, "Delivery by receiver state": an `llm-as-a-verifier` attempt
 * "has no inbox and refuses letters at intake". The parent's tool refuses an
 * attempt before writing; a letter that another writer puts straight into an
 * attempt's inbox gets a "dropped" receipt naming the rule and is deleted, and
 * the attempt's model never sees it (matrix defect D2).
 */

const FAST_POLL_MS = 20;

const ATTEMPT_RULE = "verifier attempts receive no messages";

function attemptSession(): string {
	const sessionFile = join(createTestDir(), "attempt.jsonl");
	writeFileSync(getVerifierAttemptSidecarPath(sessionFile), "{}");

	return sessionFile;
}

function attempt(env: NodeJS.ProcessEnv = {}) {
	const sessionFile = attemptSession();
	const recorder = new ExtensionRecorder();
	installMessageReceiver(
		recorder.api,
		{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX, PI_SUBAGENT_PARENT_AGENT: "", ...env },
		{ pollIntervalMs: FAST_POLL_MS },
	);
	const ctx = extensionContext({ mode: "print", hasUI: false, cwd: "/repo" });
	recorder.emit(sessionStartEvent(), ctx);

	return { recorder, inbox: inboxPathForSession(sessionFile), stop: () => recorder.emit(sessionShutdownEvent(), ctx) };
}

void describe("a verifier attempt refuses letters at intake (ADR 0006)", () => {
	void it("creates no inbox of its own", () => {
		const h = attempt();

		try {
			assert.equal(existsSync(h.inbox), false);
		} finally {
			h.stop();
		}
	});

	void it("drops a letter written straight into its inbox with a receipt naming the rule, and deletes it", async () => {
		const h = attempt();

		try {
			const sent = letter({ kind: "request", body: "Look at the other attempt's branch." });
			writeLetter(h.inbox, sent);

			let receipt: ReturnType<typeof takeReceipt>;
			await waitFor(() => (receipt = takeReceipt(h.inbox, sent.id)) !== undefined, "the receipt");

			assert.deepEqual(receipt, { id: sent.id, verdict: "dropped", detail: ATTEMPT_RULE });
			assert.deepEqual(listPendingLetters(h.inbox), []);
			assert.deepEqual(readdirSync(join(h.inbox, "claimed")), [], "the letter text stayed on disk");
			assert.equal(h.recorder.sentMessages.length, 0, "the attempt's model saw the letter");
		} finally {
			h.stop();
		}
	});

	void it("stops refusing at shutdown: a later letter stays queued", async () => {
		const h = attempt();
		h.stop();
		const sent = letter();
		writeLetter(h.inbox, sent);
		await sleep(FAST_POLL_MS * 5);

		assert.equal(takeReceipt(h.inbox, sent.id), undefined);
		assert.equal(listPendingLetters(h.inbox).length, 1);
	});

	void it("installs nothing with messaging off", async () => {
		const h = attempt({ PI_SUBAGENT_DISABLE_MESSAGING: "1" });

		try {
			const sent = letter();
			writeLetter(h.inbox, sent);
			await sleep(FAST_POLL_MS * 5);

			assert.equal(takeReceipt(h.inbox, sent.id), undefined);
			assert.equal(listPendingLetters(h.inbox).length, 1);
		} finally {
			h.stop();
		}
	});
});

const run = promisify(execFile);

const RECEIVER_MODULE = fileURLToPath(new URL("../../src/runtime/message-receiver.ts", import.meta.url));

/** Pi's print mode returns without `process.exit` (AGENTS.md); a referenced handle would hold the process past this. */
const EXIT_LIMIT_MS = 5000;

const ATTEMPT_SCRIPT = `
const { installMessageReceiver } = await import(process.env.RECEIVER_MODULE);
const handlers = new Map();
const pi = { on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]), sendMessage: () => {} };
installMessageReceiver(pi, { PI_SUBAGENT_SESSION: process.env.SESSION_FILE, PI_SUBAGENT_PARENT_INBOX: "/p.jsonl.inbox" });
const ctx = { mode: "print", hasUI: false, cwd: "/", isIdle: () => true, sessionManager: { getSessionFile: () => process.env.SESSION_FILE } };
for (const handler of handlers.get("session_start") ?? []) handler({ type: "session_start", reason: "startup" }, ctx);
if (process.env.SHUTDOWN === "1") for (const handler of handlers.get("session_shutdown") ?? []) handler({ type: "session_shutdown", reason: "quit" }, ctx);
console.log("attempt receiver installed: " + (handlers.get("session_start")?.length ?? 0));
`;

async function runPrintAttempt(shutdown: boolean): Promise<string> {
	const { stdout } = await run(process.execPath, ["--input-type=module", "-e", ATTEMPT_SCRIPT], {
		env: {
			...process.env,
			RECEIVER_MODULE,
			SESSION_FILE: attemptSession(),
			SHUTDOWN: shutdown ? "1" : "0",
		},
		timeout: EXIT_LIMIT_MS,
	});

	return stdout;
}

void describe("a print-mode verifier attempt with the refusing receiver still exits (regression)", () => {
	void it("exits after session shutdown", async () => {
		assert.match(await runPrintAttempt(true), /attempt receiver installed: [1-9]/);
	});

	void it("exits even when shutdown never runs, because every handle is unref'd", async () => {
		assert.match(await runPrintAttempt(false), /attempt receiver installed: [1-9]/);
	});
});
