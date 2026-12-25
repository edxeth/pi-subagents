import type { SessionEntryLike, SessionMessageLike } from "../../session/session.ts";
import { appendFileSync, writeFileSync } from "node:fs";
import * as fc from "fast-check";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { readAppendedLines, type AppendedLinesCursor } from "../../session/appended-lines.ts";
import { describeActivity } from "../widget-format.ts";
import { createTranscriptReader, type TranscriptRun } from "../widget-session-stats.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";

const STRING = Type.String();

const MARKER = { type: "custom", customType: "pi-subagents_launch_metadata", data: {} };

// WARNING: like Pi's session loader, skip a malformed line; getEntryCount still counts it toward launchEntryCount.
function wholeTranscriptReading(lines: string[], launchEntryCount: number, runStart: number) {
	const entries: (SessionEntryLike | null)[] = [];

	for (const line of lines.filter((each) => each.trim())) {
		try {
			entries.push(JSON.parse(line));
		} catch {
			entries.push(null);
		}
	}

	let activityStart = 0;

	for (let i = entries.length - 1; i >= 0; i--) {
		const entry: { type?: unknown; customType?: unknown } | null = entries[i] ?? null;

		if (entry?.type === "custom" && entry.customType === MARKER.customType) {
			activityStart = i + 1;
			break;
		}
	}

	const summarize = (from: number) => {
		let messageCount = 0;
		let toolUses = 0;
		let totalTokens = 0;
		let lastAssistant: SessionMessageLike | null = null;
		let lastAssistantWithUsage: SessionMessageLike | null = null;
		let lastAssistantIndex = -1;

		for (let i = from; i < entries.length; i++) {
			const entry = entries[i];

			if (entry?.type !== "message") continue;
			const message = entry.message;

			if (message?.role === "toolResult") {
				toolUses++;
				continue;
			}

			messageCount++;

			if (message?.role !== "assistant") continue;
			lastAssistant = message;
			lastAssistantIndex = i;

			if (message.usage) {
				lastAssistantWithUsage = message;
				totalTokens += message.usage.totalTokens ?? 0;
			}
		}

		return { messageCount, toolUses, totalTokens, lastAssistant, lastAssistantWithUsage, lastAssistantIndex };
	};

	const summary = summarize(activityStart);
	const runFrom = launchEntryCount > 0 ? launchEntryCount : activityStart;
	const run = summarize(runFrom);
	const pending = new Map<string, string>();

	for (const block of Array.isArray(run.lastAssistant?.content) ? run.lastAssistant.content : []) {
		if (block.type === "toolCall" && Value.Check(STRING, block.id)) pending.set(block.id, String(block.name));
	}

	for (let i = Math.max(run.lastAssistantIndex + 1, runFrom); i < entries.length; i++) {
		const message = entries[i]?.type === "message" ? entries[i]?.message : undefined;

		if (message?.role === "toolResult" && Value.Check(STRING, message.toolCallId)) pending.delete(message.toolCallId);
	}

	let startedAt: number | undefined = runStart;

	for (let i = entries.length - 1; i >= runFrom; i--) {
		if (entries[i]?.type !== "message") continue;
		const stamp = entries[i]?.timestamp;
		startedAt = Value.Check(STRING, stamp) ? Date.parse(stamp) : undefined;
		break;
	}

	const text = Array.isArray(run.lastAssistant?.content)
		? run.lastAssistant.content.flatMap((block) => (block.type === "text" ? [String(block.text)] : [])).join("\n")
		: "";

	return {
		messageCount: summary.messageCount,
		toolUses: summary.toolUses,
		totalTokens: summary.totalTokens,
		contextTokens: summary.lastAssistantWithUsage?.usage?.totalTokens,
		contextLabel: undefined,
		lastAssistantText: text,
		pendingToolCount: pending.size,
		activity: describeActivity([...pending.values()], text),
		activityStartedAt: startedAt,
	};
}

const callId = fc.constantFrom("c1", "c2", "c3");

const message = fc.oneof(
	fc.record({ role: fc.constant("user"), content: fc.constant([{ type: "text", text: "go" }]) }),
	fc.record({
		role: fc.constant("assistant"),
		content: fc.array(
			fc.oneof(
				fc.record({ type: fc.constant("text"), text: fc.constantFrom("done", "looking") }),
				fc.record({ type: fc.constant("toolCall"), id: callId, name: fc.constantFrom("bash", "read", "edit") }),
			),
			{ maxLength: 3 },
		),
		usage: fc.option(fc.record({ totalTokens: fc.nat({ max: 5000 }) }), { nil: undefined }),
	}),
	fc.record({ role: fc.constant("toolResult"), toolCallId: callId, content: fc.constant([]) }),
);

const line = fc.oneof(
	{
		weight: 6,
		arbitrary: fc
			.record({
				type: fc.constant("message"),
				timestamp: fc.integer({ min: 0, max: 4_000_000_000_000 }).map((ms) => new Date(ms).toISOString()),
				message,
			})
			.map((entry) => JSON.stringify(entry)),
	},
	{ weight: 1, arbitrary: fc.constant(JSON.stringify(MARKER)) },
	{ weight: 1, arbitrary: fc.constantFrom("", "   ", "{torn", "null", JSON.stringify({ type: "model_change" })) },
);

void describe("the incremental transcript fold", () => {
	void it("shows what the whole-transcript reading showed, for any lines, run start and earlier read", () => {
		const dir = createTestDir();
		let count = 0;

		fc.assert(
			fc.property(
				fc.array(line, { maxLength: 30 }),
				fc.nat({ max: 32 }),
				fc.nat(),
				fc.nat({ max: 30 }),
				(lines, launchEntryCount, startTime, readAfter) => {
					const sessionFile = join(dir, `child-${count++}.jsonl`);
					const run: TranscriptRun = { sessionFile, startTime, launchEntryCount };
					const readTranscript = createTranscriptReader(() => undefined);
					const written = lines.map((each) => `${each}\n`);

					writeFileSync(sessionFile, written.slice(0, readAfter).join(""));
					readTranscript(run);
					appendFileSync(sessionFile, written.slice(readAfter).join(""));
					readTranscript(run);

					assert.deepEqual(run, {
						sessionFile,
						startTime,
						launchEntryCount,
						...wholeTranscriptReading(lines, launchEntryCount, startTime),
					});
				},
			),
		);
	});

	void it("hands over every complete line once, in order, however the appends and the reads are cut", () => {
		const dir = createTestDir();
		let run = 0;

		fc.assert(
			fc.property(
				fc.array(fc.string({ unit: fc.constantFrom("a", "é", "😀", "{", "\n"), maxLength: 40 }), { maxLength: 12 }),
				fc.integer({ min: 1, max: 64 }),
				(appends, chunkBytes) => {
					const file = join(dir, `t-${run++}.jsonl`);
					writeFileSync(file, "");
					const seen: string[] = [];
					let cursor: AppendedLinesCursor | undefined;

					let written = 0;
					let sofar = "";

					for (const chunk of appends) {
						appendFileSync(file, chunk);
						written += Buffer.byteLength(chunk);
						cursor = readAppendedLines(
							file,
							cursor,
							{
								onRestart: () => assert.equal(seen.length, 0, "no restart after the first read"),
								onLine: (text) => seen.push(text),
							},
							chunkBytes,
						);
						assert.equal(cursor.scannedTo, written, "each read scans only the bytes that arrived since the last one");
						sofar += chunk;
						assert.equal(
							cursor.unfinishedLineStart,
							Buffer.byteLength(sofar.slice(0, sofar.lastIndexOf("\n") + 1)),
							"a torn line waits on disk from its start offset",
						);
					}

					const whole = appends.join("");
					assert.deepEqual(seen, whole.split("\n").slice(0, -1));
				},
			),
			{ numRuns: 60 },
		);
	});

	void it("keeps no byte of an unfinished line in memory between reads, and hands it over whole once its newline arrives", () => {
		const file = join(createTestDir(), "long.jsonl");
		writeFileSync(file, "a".repeat(1 << 20));
		const seen: string[] = [];
		const lines = { onRestart: () => assert.equal(seen.length, 0), onLine: (text: string) => seen.push(text) };
		let cursor = readAppendedLines(file, undefined, lines, 4096);
		appendFileSync(file, "b".repeat(1 << 20));
		cursor = readAppendedLines(file, cursor, lines, 4096);

		const held = Object.values(cursor)
			.flat()
			.filter((value) => Buffer.isBuffer(value))
			.reduce((bytes, value) => bytes + value.length, 0);

		assert.ok(held <= 2 * 4096, `the cursor holds ${held} bytes, only its two check windows`);
		assert.deepEqual(seen, []);

		appendFileSync(file, "c\nd");
		readAppendedLines(file, cursor, lines, 4096);
		assert.deepEqual(seen, [`${"a".repeat(1 << 20)}${"b".repeat(1 << 20)}c`]);
	});

	void it("after any mix of appends and in-place rewrites, the lines since the last restart are the file's complete lines", () => {
		const dir = createTestDir();
		let run = 0;
		const text = fc.string({ unit: fc.constantFrom("a", "b", "é", "\n"), maxLength: 40 });

		const step = fc.oneof(
			fc.record({ kind: fc.constant("append" as const), text }),
			fc.record({ kind: fc.constant("rewrite" as const), text }),
		);

		fc.assert(
			fc.property(fc.array(step, { maxLength: 12 }), fc.integer({ min: 1, max: 64 }), (steps, chunkBytes) => {
				const file = join(dir, `r-${run++}.jsonl`);
				writeFileSync(file, "");
				let seen: string[] = [];
				let whole = "";
				let cursor: AppendedLinesCursor | undefined;

				for (const each of steps) {
					if (each.kind === "append") {
						appendFileSync(file, each.text);
						whole += each.text;
					} else {
						writeFileSync(file, each.text);
						whole = each.text;
					}

					cursor = readAppendedLines(
						file,
						cursor,
						{
							onRestart: () => {
								seen = [];
							},
							onLine: (complete) => seen.push(complete),
						},
						chunkBytes,
					);
					assert.deepEqual(seen, whole.split("\n").slice(0, -1));
				}
			}),
			{ numRuns: 200 },
		);
	});
});
