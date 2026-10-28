import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentDefaults as loadAgentDefaultsFromDefinitions } from "../../src/agents/definitions.ts";
import { resolveSubagentCwd } from "../../src/launch/runtime-paths.ts";
import { getEntries } from "../../src/session/session.ts";
import { isJsonObject, type JsonObject, type JsonValue } from "../../src/session/session-json.ts";

/** Fixture roots this process created through `createTestDir` and has not removed yet. */
const createdTestDirs = new Set<string>();

/**
 * Create a fresh fixture root under the system tmpdir. The root is registered
 * for removal, so a test process leaves no `subagents-test-*` roots behind:
 * `removeCreatedTestDir` removes one early (for a suite's own teardown), and
 * the exit hook below sweeps whatever is left when the process ends.
 */
export function createTestDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "subagents-test-"));
	createdTestDirs.add(dir);

	return dir;
}

/** Remove one fixture root created by `createTestDir` and drop it from the sweep set. */
export function removeCreatedTestDir(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
	createdTestDirs.delete(dir);
}

process.on("exit", () => {
	for (const dir of createdTestDirs) rmSync(dir, { recursive: true, force: true });
	createdTestDirs.clear();
});

export function createSessionFile(dir: string, entries: object[]): string {
	const file = join(dir, "test-session.jsonl");
	const content = `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
	writeFileSync(file, content);

	return file;
}

export interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
}

/** A promise plus the function that resolves it, for tests that settle work at a chosen moment. */
export function createDeferred<T>(): Deferred<T> {
	const settlers: Array<(value: T) => void> = [];

	const promise = new Promise<T>((settle) => {
		settlers.push(settle);
	});

	return {
		promise,
		resolve: (value) => {
			for (const settle of settlers) settle(value);
		},
	};
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const WAIT_UNTIL_POLL_MS = 20;

/** Poll until the condition holds; throws, naming `what`, when the time runs out. For real processes, which need seconds. */
export async function waitUntil(condition: () => boolean, what: string, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(WAIT_UNTIL_POLL_MS);
	}
}

const FILE_POLL_ATTEMPTS = 50;

const FILE_POLL_INTERVAL_MS = 10;

export function hasNonWhitespace(text: string): boolean {
	return text.trim().length > 0;
}

function hasAnyText(text: string): boolean {
	return text.length > 0;
}

/**
 * Poll every 10 ms, at most 50 times, until the file's text satisfies `isReady`
 * (default: non-empty). Throws with the last content when the budget runs out.
 * Pass `hasNonWhitespace` when a partial write of only whitespace must not count.
 */
export async function readNonEmptyFileEventually(
	path: string,
	isReady: (text: string) => boolean = hasAnyText,
): Promise<string> {
	let lastText = "";

	for (let attempt = 0; attempt < FILE_POLL_ATTEMPTS; attempt++) {
		if (existsSync(path)) {
			lastText = readFileSync(path, "utf8");

			if (isReady(lastText)) return lastText;
		}

		// Polling is inherently sequential: each attempt must follow the previous delay.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(FILE_POLL_INTERVAL_MS);
	}

	throw new Error(`Timed out waiting for ${path}; last content: ${lastText}`);
}

export function writeExecutable(dir: string, name: string, content: string): string {
	const file = join(dir, name);
	writeFileSync(file, content);
	chmodSync(file, 0o755);

	return file;
}

export function getAgentConfigDirForTest(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function resolveSubagentCwdForTest(rawCwd: string | null, baseCwd = process.cwd()): string {
	if (!rawCwd) return baseCwd;

	return rawCwd.startsWith("/") ? rawCwd : join(baseCwd, rawCwd);
}

export function loadAgentDefaultsForTest(agentName: string, cwdHint?: string | null, baseCwd = process.cwd()) {
	return loadAgentDefaultsFromDefinitions(agentName, cwdHint, baseCwd, resolveSubagentCwd);
}

/** Read a session JSONL file whose every line is a JSON object. Throws on any other line. */
export function readSessionEntryObjects(sessionFile: string): JsonObject[] {
	return getEntries(sessionFile).map((entry) => {
		assert.ok(isJsonObject(entry), `Expected a JSON object line in ${sessionFile}: ${JSON.stringify(entry)}`);

		return entry;
	});
}

function isUserMessageEntry(entry: JsonValue): boolean {
	if (!isJsonObject(entry) || entry.type !== "message") return false;

	return isJsonObject(entry.message) && entry.message.role === "user";
}

export function createForkSessionFileForTest(parentSessionFile: string, childSessionFile: string): void {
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
