import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadAgentDefaults as loadAgentDefaultsFromDefinitions } from "../../src/agents/definitions.ts";
import { resolveSubagentCwd } from "../../src/launch/runtime-paths.ts";
import { getEntries } from "../../src/session/session.ts";
import { isJsonObject, type JsonValue } from "../../src/session/session-json.ts";

const createdTestDirs = new Set<string>();

export function createTestDir() {
	const dir = mkdtempSync(join(tmpdir(), "subagents-test-"));
	createdTestDirs.add(dir);

	return dir;
}

export function removeCreatedTestDir(dir: string) {
	rmSync(dir, { recursive: true, force: true });
	createdTestDirs.delete(dir);
}

process.on("exit", () => {
	for (const dir of createdTestDirs) rmSync(dir, { recursive: true, force: true });
	createdTestDirs.clear();
});

export function createSessionFile(dir: string, entries: object[]) {
	const file = join(dir, "test-session.jsonl");
	const content = `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
	writeFileSync(file, content);

	return file;
}

export interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
}

export function createDeferred<T>() {
	const settlers: Array<(value: T) => void> = [];

	const promise = new Promise<T>((settle) => {
		settlers.push(settle);
	});

	const deferred: Deferred<T> = {
		promise,
		resolve: (value) => {
			for (const settle of settlers) settle(value);
		},
	};

	return deferred;
}

export function sleep(ms: number) {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function assertNoNetwork(t: TestContext, what: string) {
	const fetchSpy = t.mock.method(globalThis, "fetch");
	t.after(() => assert.equal(fetchSpy.mock.callCount(), 0, `${what} must not reach the network`));
}

const WAIT_UNTIL_POLL_MS = 20;

export async function waitUntil(condition: () => boolean, what: string, timeoutMs: number) {
	const deadline = Date.now() + timeoutMs;

	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
		await delay(WAIT_UNTIL_POLL_MS);
	}
}

const FILE_POLL_ATTEMPTS = 50;

const FILE_POLL_INTERVAL_MS = 10;

export function hasNonWhitespace(text: string) {
	return text.trim().length > 0;
}

function hasAnyText(text: string) {
	return text.length > 0;
}

export async function readNonEmptyFileEventually(path: string, isReady: (text: string) => boolean = hasAnyText) {
	let lastText = "";

	for (let attempt = 0; attempt < FILE_POLL_ATTEMPTS; attempt++) {
		if (existsSync(path)) {
			lastText = readFileSync(path, "utf8");

			if (isReady(lastText)) return lastText;
		}

		// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
		await delay(FILE_POLL_INTERVAL_MS);
	}

	throw new Error(`Timed out waiting for ${path}; last content: ${lastText}`);
}

export function writeExecutable(dir: string, name: string, content: string) {
	const file = join(dir, name);
	writeFileSync(file, content);
	chmodSync(file, 0o755);

	return file;
}

export function resolveSubagentCwdForTest(rawCwd: string | null, baseCwd = process.cwd()) {
	if (!rawCwd) return baseCwd;

	return rawCwd.startsWith("/") ? rawCwd : join(baseCwd, rawCwd);
}

export function loadAgentDefaultsForTest(agentName: string, cwdHint?: string | null, baseCwd = process.cwd()) {
	return loadAgentDefaultsFromDefinitions(agentName, cwdHint, baseCwd, resolveSubagentCwd);
}

export function readSessionEntryObjects(sessionFile: string) {
	return getEntries(sessionFile).map((entry) => {
		assert.ok(isJsonObject(entry), `Expected a JSON object line in ${sessionFile}: ${JSON.stringify(entry)}`);

		return entry;
	});
}

function isUserMessageEntry(entry: JsonValue) {
	if (!isJsonObject(entry) || entry.type !== "message") return false;

	return isJsonObject(entry.message) && entry.message.role === "user";
}

export function createForkSessionFileForTest(parentSessionFile: string, childSessionFile: string) {
	const entries = getEntries(parentSessionFile);
	const lastUserIndex = entries.findLastIndex(isUserMessageEntry);
	const cleanEntries = lastUserIndex === -1 ? entries : entries.slice(0, lastUserIndex);
	const contentEntries = cleanEntries.filter((entry) => !isJsonObject(entry) || entry.type !== "session");

	const header = {
		type: "session",
		version: 3,
		id: `child-${Date.now()}`,
		timestamp: new Date().toISOString(),
		cwd: process.cwd(),
		parentSession: parentSessionFile,
	};

	writeFileSync(childSessionFile, `${[header, ...contentEntries].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

export const SESSION_HEADER = { type: "session", id: "sess-001", version: 3 };

export const MODEL_CHANGE = {
	type: "model_change",
	id: "mc-001",
	parentId: null,
};

export const USER_MSG = {
	type: "message",
	id: "user-001",
	parentId: "mc-001",
	message: {
		role: "user",
		content: [{ type: "text", text: "Hello, sketch something" }],
	},
};

export const ASSISTANT_MSG = {
	type: "message",
	id: "asst-001",
	parentId: "user-001",
	message: {
		role: "assistant",
		content: [{ type: "text", text: "Here is my outline..." }],
	},
};

export const ASSISTANT_MSG_2 = {
	type: "message",
	id: "asst-002",
	parentId: "asst-001",
	message: {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Let me think..." },
			{ type: "text", text: "Updated outline with details." },
		],
	},
};

export const TOOL_RESULT = {
	type: "message",
	id: "tool-001",
	parentId: "asst-001",
	message: {
		role: "toolResult",
		toolCallId: "tc-001",
		toolName: "bash",
		content: [{ type: "text", text: "output here" }],
	},
};
