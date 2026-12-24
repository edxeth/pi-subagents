import { appendFileSync, writeFileSync } from "node:fs";
import { activeBranchLines, type HistoryIndex, readHistoryIndex } from "../session-history-index.ts";
import { assert, createTestDir, describe, it, join } from "../../../../test/support/index.ts";
import {
	ObservationSession,
	textBlock,
	thinkingBlock,
	toolCallBlock,
} from "../../../../test/support/observation-sessions.ts";

function indexOf(sessionFile: string) {
	const read = readHistoryIndex(sessionFile);

	if (read.kind !== "ok") throw new Error(`no index for ${sessionFile}`);

	return read;
}

function numbered(index: HistoryIndex) {
	return [...index.byNumber.values()].map((entry) => `${entry.number} ${entry.kind} ${entry.name ?? entry.label}`);
}

function sessionPath() {
	return join(createTestDir(), "child.jsonl");
}

void describe("session history index (plan 3.2, 3.5)", () => {
	void it("numbers prompts, replies, tool calls and session events in file order, thinking and results unnumbered", () => {
		const session = new ObservationSession();
		session.system();
		session.user("Fix the build.");
		session.assistant([
			thinkingBlock("plan"),
			textBlock("Looking."),
			toolCallBlock("c1", "bash", { command: "npm test" }),
		]);
		session.toolResult("c1", "bash", "ok");
		session.append({ type: "model_change", provider: "p", modelId: "m" });
		session.append({ type: "custom", customType: "state", data: { big: true } });
		session.assistant([textBlock("Done.")]);
		const file = sessionPath();
		session.write(file);

		assert.deepEqual(numbered(indexOf(file).index), [
			'1 prompt user: "Fix the build."',
			"2 reply Looking.",
			"3 tool bash",
			"4 model p/m",
			"5 reply Done.",
		]);
	});

	void it("keeps every number when the file grows, and reads only the new bytes", () => {
		const session = new ObservationSession();
		session.user("one");
		session.assistant([toolCallBlock("c1", "read", { path: "a" })]);
		const file = sessionPath();
		session.write(file);
		const first = indexOf(file);
		assert.equal(first.build.cold, true);
		assert.deepEqual(numbered(first.index), ['1 prompt user: "one"', "2 tool read"]);
		assert.equal(first.index.byNumber.get("2")?.result, undefined, "no result yet");

		session.toolResult("c1", "read", "contents");
		session.user("two");
		session.write(file);
		const grown = indexOf(file);

		assert.equal(grown.build.cold, false, "an append extends the index");
		assert.ok(grown.build.bytes > 0 && grown.build.bytes < grown.index.size, "only the new bytes are read");
		assert.deepEqual(numbered(grown.index), ['1 prompt user: "one"', "2 tool read", '3 prompt user: "two"']);
		assert.equal(grown.index.byNumber.get("2")?.result?.isError, false, "the late result attaches to its call");
	});

	void it("leaves a line still being written for the next read", () => {
		const session = new ObservationSession();
		session.user("one");
		session.user("two");
		const file = sessionPath();
		session.write(file, { truncateLast: true });
		const partial = indexOf(file);

		assert.equal(partial.index.partialTail, true);
		assert.deepEqual(numbered(partial.index), ['1 prompt user: "one"']);
		session.write(file);
		assert.deepEqual(numbered(indexOf(file).index), ['1 prompt user: "one"', '2 prompt user: "two"']);
	});

	void it("rebuilds when the file shrinks or its first bytes change, as when Pi rewrites it", () => {
		const file = sessionPath();
		const session = new ObservationSession();
		session.user("first version");
		session.user("more");
		session.write(file);
		indexOf(file);

		const shorter = new ObservationSession();
		shorter.user("x");
		shorter.write(file);
		const shrunk = indexOf(file);
		assert.equal(shrunk.build.cold, true);
		assert.deepEqual(numbered(shrunk.index), ['1 prompt user: "x"']);

		const lines = session.entries.map((entry) => JSON.stringify(entry));
		lines[0] = lines[0].replace('"version":3', '"version":4');
		writeFileSync(file, `${lines.join("\n")}\n`);
		const rewritten = indexOf(file);
		assert.equal(rewritten.build.cold, true, "same or larger size, other first bytes");
		assert.deepEqual(numbered(rewritten.index), ['1 prompt user: "first version"', '2 prompt user: "more"']);
	});

	void it("numbers nested calls under their caller at any depth, from Pi's record", () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("cm", "codemode", { code: "..." })]);
		session.toolResultWith("cm", "codemode", [textBlock("done")], {
			nestedCalls: {
				complete: false,
				calls: [
					{ id: "cm/1", name: "bash", arguments: { command: "ls" }, status: "ok", durationMs: 5 },
					{ id: "cm/2", name: "subagent", argumentsBytes: 9000, status: "error", error: "boom" },
					{ id: "cm/2/1", name: "read", arguments: { path: "x" }, status: "unfinished" },
				],
			},
		});
		const file = sessionPath();
		session.write(file);
		const { index } = indexOf(file);
		const call = index.byNumber.get("1");

		assert.deepEqual(numbered(index), [
			"1 tool codemode",
			"1.1 nested bash",
			"1.2 nested subagent",
			"1.2.1 nested read",
		]);
		assert.equal(call?.result?.nestedIncomplete, true);
		assert.equal(index.byNumber.get("1.2")?.nested?.argumentsBytes, 9000);
		assert.equal(index.byNumber.get("1.2")?.label, "(arguments omitted)");
	});

	void it("reads a large result's facts without its output, the same as a full parse would", () => {
		const big = 'y"\\'.repeat(40_000);
		const session = new ObservationSession();
		session.assistant([
			toolCallBlock("c1", "bash", { command: "cat big" }),
			toolCallBlock("c2", "read", { path: "p.png" }),
		]);
		session.toolResultWith("c1", "bash", [textBlock(big)], {
			details: { truncation: { truncated: true }, fullOutputPath: "/tmp/out.txt" },
			isError: true,
			durationMs: 1500,
		});
		session.toolResultWith("c2", "read", [
			textBlock("small"),
			{ type: "image", data: "A".repeat(80_000), mimeType: "image/png" },
		]);
		const file = sessionPath();
		session.write(file);
		const { index } = indexOf(file);
		const result = index.byNumber.get("1")?.result;

		assert.equal(result?.isError, true);
		assert.equal(result?.durationMs, 1500);
		assert.equal(result?.cut, true);
		assert.equal(result?.fullOutputPath, "/tmp/out.txt");
		assert.equal(result?.exact, false, "the size of a large output is its stored size");
		assert.ok((result?.outputBytes ?? 0) >= big.length);
		assert.equal(index.byNumber.get("2")?.result?.images, 1);
	});

	void it("marks entries off the active branch, following an operator's branch move", () => {
		const session = new ObservationSession();
		const kept = session.user("keep");
		session.user("abandon");
		session.moveLeaf(kept);
		session.user("after the move");
		const file = sessionPath();
		session.write(file);
		const { index } = indexOf(file);
		const active = activeBranchLines(index, undefined);
		const onBranch = index.entries.filter((entry) => active.has(entry.line)).map((entry) => entry.number);

		assert.deepEqual(onBranch, ["1", "3"], "entry 2 keeps its number off the branch");

		const moved = activeBranchLines(index, { leafId: kept, at: session.clock + 10_000 });
		assert.deepEqual(
			index.entries.filter((entry) => moved.has(entry.line)).map((entry) => entry.number),
			["1"],
		);
	});

	void it("counts a malformed complete line and keeps going", () => {
		const session = new ObservationSession();
		session.user("one");
		const file = sessionPath();
		session.write(file);
		appendFileSync(file, "{not json\n");
		session.user("two");
		appendFileSync(file, `${JSON.stringify(session.entries.at(-1))}\n`);
		const { index } = indexOf(file);

		assert.equal(index.malformed, 1);
		assert.deepEqual(numbered(index), ['1 prompt user: "one"', '2 prompt user: "two"']);
	});

	void it("reports a missing file", () => {
		assert.deepEqual(readHistoryIndex(sessionPath()), { kind: "missing" });
	});
});
