import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	findLastSubagentOutputWithSource,
	findLatestAssistantContextSnapshot,
	getEntries,
	getEntryCount,
	getLeafId,
	getNewEntries,
	mergeNewEntries,
	readSessionEntryLike,
} from "../../src/session/session.ts";
import { assert, createTestDir, rmSync, writeFileSync } from "../support/index.ts";

/** One line per record, mixing shapes a partial or historical session can contain. */
const MIXED_LINES = [
	'{"type":"session","version":3,"id":"h","cwd":"/work","parentSession":"/p.jsonl"}',
	'{"type":"future_entry","id":"x1","parentId":"h","payload":{"nested":[1,2,{"deep":true}]}}',
	"5",
	"[]",
	'{"type":"message","id":"m1","parentId":"x1"}',
	'{"id":"legacy-no-type"}',
];

void describe("session JSONL wire reader", () => {
	void it("returns every non-empty line untouched, headers and unknown records included", () => {
		const dir = createTestDir();

		try {
			const file = join(dir, "s.jsonl");
			writeFileSync(file, `${MIXED_LINES.join("\n")}\n\n   \n`);

			const entries = getEntries(file);

			assert.equal(entries.length, MIXED_LINES.length);
			assert.equal(getEntryCount(file), MIXED_LINES.length);
			assert.deepEqual(
				entries,
				MIXED_LINES.map((line) => JSON.parse(line)),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("keeps positions aligned with line counts when slicing new entries", () => {
		const dir = createTestDir();

		try {
			const file = join(dir, "s.jsonl");
			writeFileSync(file, `${MIXED_LINES.join("\n")}\n`);

			assert.deepEqual(getNewEntries(file, 2), [
				5,
				[],
				{ type: "message", id: "m1", parentId: "x1" },
				{ id: "legacy-no-type" },
			]);
			assert.equal(getNewEntries(file, MIXED_LINES.length).length, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("reports a malformed line with its path, line number and the parser cause", () => {
		const dir = createTestDir();

		try {
			const file = join(dir, "s.jsonl");
			writeFileSync(file, '{"type":"session"}\n{"broken":\n');

			let thrown: Error | undefined;

			try {
				getEntries(file);
			} catch (error) {
				if (error instanceof Error) thrown = error;
			}

			assert.ok(thrown?.message.startsWith(`Invalid session JSONL at ${file}:2: `));
			assert.ok(thrown?.cause instanceof SyntaxError);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("copies new records verbatim, including fields and record kinds it does not understand", () => {
		const dir = createTestDir();

		try {
			const source = join(dir, "source.jsonl");
			const target = join(dir, "target.jsonl");
			writeFileSync(source, `${MIXED_LINES.join("\n")}\n`);
			writeFileSync(target, "");

			const merged = mergeNewEntries(source, target, 1);

			assert.equal(merged.length, MIXED_LINES.length - 1);
			assert.deepEqual(
				readFileSync(target, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line)),
				MIXED_LINES.slice(1).map((line) => JSON.parse(line)),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("returns a null leaf when the last record carries no string id", () => {
		const dir = createTestDir();

		try {
			const file = join(dir, "s.jsonl");
			writeFileSync(file, '{"type":"message","id":"a"}\n{"type":"message","id":7}\n');
			assert.equal(getLeafId(file), null);
			appendFileSync(file, '{"type":"message","id":"b"}\n');
			assert.equal(getLeafId(file), "b");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

void describe("session message projections", () => {
	void it("reads the latest assistant usage and takes provider and model only when they are strings", () => {
		assert.deepEqual(
			findLatestAssistantContextSnapshot([
				{ type: "message", message: { role: "assistant", usage: { totalTokens: 10 }, provider: "old" } },
				{ type: "message", message: { role: "user" } },
				{
					type: "message",
					message: {
						role: "assistant",
						usage: { input: 3, output: 4, cacheRead: 5, cacheWrite: 6 },
						provider: "p",
						model: 9,
					},
				},
			]),
			{ contextTokens: 18, provider: "p" },
		);
	});

	void it("reports an empty usage object as zero tokens and skips assistants without usage", () => {
		assert.deepEqual(
			findLatestAssistantContextSnapshot([
				{ type: "message", message: { role: "assistant", usage: { totalTokens: 77 } } },
				{ type: "message", message: { role: "assistant", usage: {} } },
				{ type: "message", message: { role: "assistant" } },
			]),
			{ contextTokens: 0 },
		);
		assert.equal(findLatestAssistantContextSnapshot([{ type: "custom" }]), undefined);
	});

	void it("tolerates non-object lines and a non-object usage instead of throwing", () => {
		assert.deepEqual(
			findLatestAssistantContextSnapshot([
				{ type: "message", message: { role: "assistant", usage: { totalTokens: 9 } } },
				{ type: "message", message: { role: "assistant", usage: "lots" } },
				"x",
				null,
			]),
			{ contextTokens: 9 },
		);
		assert.equal(findLatestAssistantContextSnapshot(["x", null, 3]), undefined);
	});

	void it("tolerates message entries whose message is not an object and still finds earlier output", () => {
		assert.deepEqual(
			findLastSubagentOutputWithSource([
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
				{ type: "message", message: "oops" },
				{ type: "message" },
			]),
			{ summary: "done", summarySource: "subagent" },
		);
	});

	void it("projects an entry for runtime readers without keeping malformed fields", () => {
		assert.deepEqual(
			readSessionEntryLike({
				type: "message",
				message: {
					role: "assistant",
					stopReason: 4,
					model: "m",
					usage: { input: 1, output: "2" },
					content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }, "stray", { type: 3 }],
				},
			}),
			{
				type: "message",
				message: {
					role: "assistant",
					model: "m",
					usage: { input: 1 },
					content: [{ type: "toolCall", id: "c1", name: "bash" }, {}],
				},
			},
		);
		assert.deepEqual(readSessionEntryLike(7), {});
		assert.deepEqual(readSessionEntryLike({ type: "message", message: "x" }), { type: "message" });
	});
});
