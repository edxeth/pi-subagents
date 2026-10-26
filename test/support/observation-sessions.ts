import { writeFileSync } from "node:fs";
import type { JsonObject, JsonValue } from "../../src/session/session-json.ts";
import type { ChildStateSnapshot } from "../../src/session/child-state-sidecar.ts";

/** Start time of every observation fixture session: 2026-10-26T12:00:00Z. */
export const OBSERVATION_T0 = Date.parse("2026-10-26T12:00:00.000Z");

/** A content block of an assistant message. */
type Block = JsonObject;

export function textBlock(text: string): Block {
	return { type: "text", text };
}

export function thinkingBlock(thinking: string): Block {
	return { type: "thinking", thinking, thinkingSignature: "sig" };
}

export function toolCallBlock(id: string, name: string, args: JsonObject): Block {
	return { type: "toolCall", id, name, arguments: args };
}

/**
 * A child session JSONL file built entry by entry, the way Pi appends it: each
 * entry hangs under the current leaf and is one second after the previous one.
 */
export class ObservationSession {
	readonly entries: JsonObject[] = [];
	private leaf: string | null = null;
	private nextId = 1;
	private nextAt = OBSERVATION_T0;

	constructor() {
		this.entries.push({ type: "session", version: 3, id: "child-session", timestamp: this.iso(), cwd: "/work" });
	}

	/** Time of the next entry, in epoch milliseconds. */
	get clock(): number {
		return this.nextAt;
	}

	private iso(): string {
		return new Date(this.nextAt).toISOString();
	}

	/** Append an entry under the current leaf and return its id. */
	append(entry: JsonObject): string {
		const id = `e${this.nextId++}`;
		this.entries.push({ ...entry, id, parentId: this.leaf, timestamp: this.iso() });
		this.leaf = id;
		this.nextAt += 1000;

		return id;
	}

	/** Move the leaf to an earlier entry, as `/tree` does; nothing is written until the next entry. */
	moveLeaf(id: string): void {
		this.leaf = id;
	}

	user(text: string): string {
		return this.append({
			type: "message",
			message: { role: "user", content: [textBlock(text)], timestamp: this.nextAt },
		});
	}

	system(): string {
		return this.append({
			type: "message",
			message: { role: "system", content: "", sections: { preamble: "SYSTEM PROMPT TEXT" }, timestamp: this.nextAt },
		});
	}

	assistant(blocks: Block[], extra: JsonObject = {}): string {
		return this.append({
			type: "message",
			message: { role: "assistant", content: blocks, stopReason: "stop", ...extra, timestamp: this.nextAt },
		});
	}

	toolResult(toolCallId: string, toolName: string, text: string, isError = false): string {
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

	compaction(firstKeptEntryId: string, tokensBefore: number): string {
		return this.append({ type: "compaction", summary: "Earlier work summarized.", firstKeptEntryId, tokensBefore });
	}

	contextEdit(targetId: string, replacement: JsonValue): string {
		return this.append({ type: "context_edit", targetId, replacement });
	}

	/** Write the JSONL file. `truncateLast` cuts the last line in half and drops its newline, as a reader sees a write in progress. */
	write(sessionFile: string, options: { truncateLast?: boolean } = {}): void {
		const lines = this.entries.map((entry) => JSON.stringify(entry));

		if (!options.truncateLast) {
			writeFileSync(sessionFile, `${lines.join("\n")}\n`);

			return;
		}

		const last = lines.pop() ?? "";
		writeFileSync(sessionFile, `${lines.join("\n")}\n${last.slice(0, Math.floor(last.length / 2))}`);
	}
}

/** A child transcript and the state file its runtime wrote at the same moment. */
export interface ObservationScenario {
	session: ObservationSession;
	state: ChildStateSnapshot;
}

/** A complete state snapshot of a running child at `OBSERVATION_T0`, with the given fields replaced. */
export function childStateFixture(overrides: Partial<ChildStateSnapshot> = {}): ChildStateSnapshot {
	return {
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
}

/** Sequential tools: one reply asks for three calls; the first has its result, the second runs, the third waits in the queue. */
export function sequentialToolsSession(): ObservationScenario {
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

	return { session, state };
}

/** Parallel tools: one reply asks for two reads; both run at once and neither has a result yet. */
export function parallelToolsSession(): ObservationScenario {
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

	return { session, state };
}

/** A long streaming reply: the transcript ends at the last tool result, while the child streams for minutes. */
export function longStreamingReplySession(): ObservationScenario {
	const session = new ObservationSession();
	session.user("Write the report.");
	session.assistant([textBlock("Reading the notes first."), toolCallBlock("call-r", "read", { path: "notes.md" })]);
	session.toolResult("call-r", "read", "x".repeat(3000));

	const state = childStateFixture({
		state: "streaming",
		since: session.clock,
		lastActivityAt: session.clock + 170_000,
	});

	return { session, state };
}

/** Codemode: a script call runs and makes nested calls the transcript cannot show until the script returns. */
export function codemodeNestedSession(): ObservationScenario {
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

	return { session, state };
}
