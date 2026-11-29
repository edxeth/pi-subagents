import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getArtifactStorageRoot } from "../../src/artifact-storage.ts";
import { JOB_LOG_FOLDER } from "../../src/runtime/background-job-log.ts";
import { subagentJobLogSession } from "../../src/runtime/job-log-place.ts";
import type { JsonObject, JsonValue } from "../../src/session/session-json.ts";
import type { ChildStateSnapshot } from "../../src/session/child-state-sidecar.ts";

export const OBSERVATION_T0 = Date.parse("2026-10-26T12:00:00.000Z");

type Block = JsonObject;

export function textBlock(text: string) {
	return { type: "text", text };
}

export function thinkingBlock(thinking: string) {
	return { type: "thinking", thinking, thinkingSignature: "sig" };
}

export function toolCallBlock(id: string, name: string, args: JsonObject) {
	return { type: "toolCall", id, name, arguments: args };
}

export class ObservationSession {
	readonly entries: JsonObject[] = [];
	private leaf: string | null = null;
	private nextId = 1;
	private nextAt = OBSERVATION_T0;

	constructor() {
		this.entries.push({ type: "session", version: 3, id: "child-session", timestamp: this.iso(), cwd: "/work" });
	}

	get clock() {
		return this.nextAt;
	}

	private iso() {
		return new Date(this.nextAt).toISOString();
	}

	append(entry: JsonObject) {
		const id = `e${this.nextId++}`;
		this.entries.push({ ...entry, id, parentId: this.leaf, timestamp: this.iso() });
		this.leaf = id;
		this.nextAt += 1000;

		return id;
	}

	moveLeaf(id: string) {
		this.leaf = id;
	}

	user(text: string) {
		return this.append({
			type: "message",
			message: { role: "user", content: [textBlock(text)], timestamp: this.nextAt },
		});
	}

	system() {
		return this.append({
			type: "message",
			message: { role: "system", content: "", sections: { preamble: "SYSTEM PROMPT TEXT" }, timestamp: this.nextAt },
		});
	}

	assistant(blocks: Block[], extra: JsonObject = {}) {
		return this.append({
			type: "message",
			message: { role: "assistant", content: blocks, stopReason: "stop", ...extra, timestamp: this.nextAt },
		});
	}

	toolResult(toolCallId: string, toolName: string, text: string, isError = false) {
		return this.append({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId,
				toolName,
				content: [textBlock(text)],
				isError,
				timestamp: this.nextAt,
			},
		});
	}

	toolResultWith(toolCallId: string, toolName: string, content: JsonObject[], extra: JsonObject = {}) {
		return this.append({
			type: "message",
			message: { role: "toolResult", toolCallId, toolName, content, isError: false, ...extra, timestamp: this.nextAt },
		});
	}

	compaction(firstKeptEntryId: string, tokensBefore: number) {
		return this.append({ type: "compaction", summary: "Earlier work summarized.", firstKeptEntryId, tokensBefore });
	}

	contextEdit(targetId: string, replacement: JsonValue) {
		return this.append({ type: "context_edit", targetId, replacement });
	}

	write(sessionFile: string, options: { truncateLast?: boolean } = {}) {
		const lines = this.entries.map((entry) => JSON.stringify(entry));

		if (!options.truncateLast) {
			writeFileSync(sessionFile, `${lines.join("\n")}\n`);

			return;
		}

		const last = lines.pop() ?? "";
		writeFileSync(sessionFile, `${lines.join("\n")}\n${last.slice(0, Math.floor(last.length / 2))}`);
	}
}

interface ObservationScenario {
	session: ObservationSession;
	state: ChildStateSnapshot;
}

export function childStateFixture(overrides: Partial<ChildStateSnapshot> = {}) {
	const snapshot: ChildStateSnapshot = {
		pid: process.pid,
		generation: `${process.pid}.1`,
		state: "tools",
		since: OBSERVATION_T0,
		updatedAt: OBSERVATION_T0,
		lastActivityAt: OBSERVATION_T0,
		turns: 3,
		toolCalls: 5,
		nestedToolCalls: 0,
		runningTools: [],
		recentToolCalls: [],
		outputLines: [],
		transcript: true,
		...overrides,
	};

	return snapshot;
}

export function childJobLogPath(sessionFile: string, id: string, project = "project") {
	const session = subagentJobLogSession(sessionFile);

	if (session === undefined) throw new Error(`${sessionFile} names no job log folder`);

	return join(getArtifactStorageRoot(), project, "artifacts", session, JOB_LOG_FOLDER, `${id}.log`);
}

export function writeChildJobLog(sessionFile: string, id: string, content: string | Buffer) {
	const path = childJobLogPath(sessionFile, id);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);

	return path;
}

export function sequentialToolsSession() {
	const session = new ObservationSession();
	session.user("Run the checks one by one.");
	session.assistant([
		toolCallBlock("call-a", "bash", { command: "npm run lint" }),
		toolCallBlock("call-b", "bash", { command: "npm run typecheck" }),
		toolCallBlock("call-c", "bash", { command: "npm test" }),
	]);
	session.toolResult("call-a", "bash", "lint ok");

	const state = childStateFixture({
		runningTools: [{ id: "call-b", name: "bash", args: '{"command":"npm run typecheck"}', startedAt: session.clock }],
	});

	return { session, state } satisfies ObservationScenario;
}

export function parallelToolsSession() {
	const session = new ObservationSession();
	session.user("Read both files.");
	session.assistant([
		toolCallBlock("call-x", "read", { path: "src/a.ts" }),
		toolCallBlock("call-y", "read", { path: "src/b.ts" }),
	]);
	const startedAt = session.clock;

	const state = childStateFixture({
		runningTools: [
			{ id: "call-x", name: "read", args: '{"path":"src/a.ts"}', startedAt },
			{ id: "call-y", name: "read", args: '{"path":"src/b.ts"}', startedAt },
		],
	});

	return { session, state } satisfies ObservationScenario;
}

export function longStreamingReplySession() {
	const session = new ObservationSession();
	session.user("Write the report.");
	session.assistant([textBlock("Reading the notes first."), toolCallBlock("call-r", "read", { path: "notes.md" })]);
	session.toolResult("call-r", "read", "x".repeat(3000));

	const state = childStateFixture({
		state: "streaming",
		since: session.clock,
		lastActivityAt: session.clock + 170_000,
	});

	return { session, state } satisfies ObservationScenario;
}

export function codemodeNestedSession() {
	const session = new ObservationSession();
	session.user("Survey the repo.");
	session.assistant([toolCallBlock("call-cm", "codemode", { code: "await tools.bash({ command: 'git log' })" })]);
	const startedAt = session.clock;

	const state = childStateFixture({
		toolCalls: 3,
		nestedToolCalls: 2,
		runningTools: [
			{ id: "call-cm", name: "codemode", args: '{"code":"await tools.bash(...)"}', startedAt },
			{
				id: "call-cm/2",
				name: "bash",
				args: '{"command":"git log"}',
				startedAt: startedAt + 4000,
				parentId: "call-cm",
			},
		],
	});

	return { session, state } satisfies ObservationScenario;
}
