import {
	ASSISTANT_MSG,
	ASSISTANT_MSG_2,
	after,
	appendBranchSummary,
	assert,
	before,
	copySessionFile,
	createSessionFile,
	createTestDir,
	describe,
	findLastAssistantMessage,
	findLastSubagentOutput,
	findLastSubagentOutputWithSource,
	findLatestAssistantContextTokens,
	getEntries,
	getEntryCount,
	getLeafId,
	getNewEntries,
	it,
	join,
	MODEL_CHANGE,
	mergeNewEntries,
	mkdirSync,
	readFileSync,
	rmSync,
	SESSION_HEADER,
	TOOL_RESULT,
	USER_MSG,
	writeFileSync,
} from "../support/index.ts";
import { isJsonObject, type JsonValue } from "../../src/session/session-json.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../../src/tools/tool-names.ts";

/** The `id` of a raw JSONL record, or undefined when the line is not an object. */
function idOf(entry: JsonValue | undefined): JsonValue | undefined {
	return isJsonObject(entry) ? entry.id : undefined;
}

void describe("session.ts", () => {
	let dir: string;

	before(() => {
		dir = createTestDir();
	});

	after(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	void describe("getEntries", () => {
		void it("throws with file path and line number for invalid json", () => {
			const file = join(dir, "invalid-session.jsonl");
			writeFileSync(file, '{"type":"session","id":"ok"}\nnot-json\n');

			assert.throws(() => getEntries(file), /Invalid session JSONL at .*invalid-session\.jsonl:2:/);
		});
	});

	void describe("getLeafId", () => {
		void it("returns last entry id", () => {
			const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
			assert.equal(getLeafId(file), "asst-001");
		});

		void it("returns null for empty file", () => {
			const file = join(dir, "empty.jsonl");
			writeFileSync(file, "");
			assert.equal(getLeafId(file), null);
		});
	});

	void describe("getEntryCount", () => {
		void it("counts non-empty lines", () => {
			const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG]);
			assert.equal(getEntryCount(file), 3);
		});

		void it("returns 0 for empty file", () => {
			const file = join(dir, "empty2.jsonl");
			writeFileSync(file, "\n\n");
			assert.equal(getEntryCount(file), 0);
		});
	});

	void describe("getNewEntries", () => {
		void it("returns entries after a given line", () => {
			const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
			const entries = getNewEntries(file, 2);
			assert.equal(entries.length, 2);
			assert.equal(idOf(entries[0]), "user-001");
			assert.equal(idOf(entries[1]), "asst-001");
		});

		void it("returns empty array when no new entries", () => {
			const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE]);
			const entries = getNewEntries(file, 2);
			assert.equal(entries.length, 0);
		});

		void it("reports the correct original line number for invalid new entries", () => {
			const file = join(dir, "invalid-new-entries.jsonl");
			writeFileSync(file, `${[JSON.stringify(SESSION_HEADER), JSON.stringify(MODEL_CHANGE), "not-json"].join("\n")}\n`);

			assert.throws(() => getNewEntries(file, 2), /Invalid session JSONL at .*invalid-new-entries\.jsonl:3:/);
		});
	});

	void describe("findLastAssistantMessage", () => {
		void it("finds last assistant text", () => {
			const entries = [USER_MSG, ASSISTANT_MSG, ASSISTANT_MSG_2];
			const text = findLastAssistantMessage(entries);
			assert.equal(text, "Updated outline with details.");
		});

		void it("joins multiple text blocks with newlines", () => {
			const entries = [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "text", text: "First line" },
							{ type: "text", text: "Second line" },
						],
					},
				},
			];

			assert.equal(findLastAssistantMessage(entries), "First line\nSecond line");
		});

		void it("skips thinking blocks, gets text only", () => {
			const entries = [ASSISTANT_MSG_2];
			const text = findLastAssistantMessage(entries);
			assert.equal(text, "Updated outline with details.");
		});

		void it("skips tool results", () => {
			const entries = [ASSISTANT_MSG, TOOL_RESULT];
			const text = findLastAssistantMessage(entries);
			assert.equal(text, "Here is my outline...");
		});

		void it("returns null when no assistant messages", () => {
			const entries = [USER_MSG];
			assert.equal(findLastAssistantMessage(entries), null);
		});

		void it("returns null for empty array", () => {
			assert.equal(findLastAssistantMessage([]), null);
		});

		void it("skips empty assistant messages and returns real content above", () => {
			const realMsg = {
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Real summary content." }],
				},
			};

			const emptyMsg = {
				type: "message",
				message: {
					role: "assistant",
					content: [],
				},
			};

			const entries = [realMsg, emptyMsg];
			assert.equal(findLastAssistantMessage(entries), "Real summary content.");
		});

		void it("surfaces errorMessage when last assistant has stopReason=error and no text", () => {
			const earlierGood = {
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Investigating the bug..." }],
				},
			};

			const overloadError = {
				type: "message",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "Anthropic 529 Overloaded after 3 retries",
				},
			};

			const entries = [earlierGood, overloadError];
			assert.equal(findLastAssistantMessage(entries), "Subagent error: Anthropic 529 Overloaded after 3 retries");
		});

		void it("prefers text content even when error stopReason is set", () => {
			const msg = {
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Here is partial output." }],
					stopReason: "error",
					errorMessage: "stream interrupted",
				},
			};

			assert.equal(findLastAssistantMessage([msg]), "Here is partial output.");
		});

		void it("surfaces a generic error when stop=error has no errorMessage", () => {
			const earlierStatus = {
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Investigating the bug..." }],
				},
			};

			const msg = {
				type: "message",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
				},
			};

			assert.equal(findLastAssistantMessage([earlierStatus, msg]), "Subagent error");
		});

		void it("marks a final response that the output token limit cut off", () => {
			// Pi 1.2 print mode exits 1 for this case, but the child's own done
			// sidecar decides a background result, so the summary must say it.
			const truncated = {
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Findings so far: the parser drops" }],
					stopReason: "length",
				},
			};

			assert.deepEqual(findLastSubagentOutputWithSource([truncated]), {
				summary:
					"Findings so far: the parser drops\n\n" +
					"Sub-agent output: the final response was cut off at the model's output token limit, so this report may be incomplete.",
				summarySource: "subagent",
			});
		});

		void it("does not scan past a final assistant length stop with no text", () => {
			const earlierStatus = {
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "I'll review the diff now." }],
				},
			};

			const finalLengthStop = {
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "thinking", thinking: "still reviewing" }],
					stopReason: "length",
				},
			};

			assert.equal(
				findLastAssistantMessage([earlierStatus, finalLengthStop]),
				"Subagent stopped before producing a result (stopReason: length)",
			);
		});
	});

	void describe("findLatestAssistantContextTokens", () => {
		void it("returns the latest assistant usage total", () => {
			const entries = [
				{
					type: "message",
					message: {
						role: "assistant",
						usage: { totalTokens: 12_000 },
					},
				},
				{
					type: "message",
					message: {
						role: "assistant",
						usage: {
							input: 100_000,
							output: 5_000,
							cacheRead: 40_000,
						},
					},
				},
			];

			assert.equal(findLatestAssistantContextTokens(entries), 145_000);
		});
	});

	void describe("findLastSubagentOutput", () => {
		void it("prefers final assistant text", () => {
			const entries = [
				TOOL_RESULT,
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Final assistant summary." }],
					},
				},
			];

			assert.equal(findLastSubagentOutput(entries), "Final assistant summary.");
		});

		void it("marks synthesized terminal errors as runtime summaries", () => {
			const terminalError = {
				type: "message",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "Provider unavailable",
				},
			};

			assert.deepEqual(findLastSubagentOutputWithSource([terminalError]), {
				summary: "Subagent error: Provider unavailable",
				summarySource: "runtime",
			});
		});

		void it("does not fall back to stale output after a terminal length stop", () => {
			const entries = [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "I'll review the diff now." }],
					},
				},
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "bash",
						content: [{ type: "text", text: "intermediate command output" }],
					},
				},
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "thinking", thinking: "still reviewing" }],
						stopReason: "length",
					},
				},
			];

			assert.equal(findLastSubagentOutput(entries), "Subagent stopped before producing a result (stopReason: length)");
		});

		void it("uses a terminating tool result after a textless tool-use boundary", () => {
			const entries = [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", name: "detached_launch", arguments: {} }],
						stopReason: "toolUse",
					},
				},
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "detached_launch",
						content: [{ type: "text", text: "INTENTIONAL_TOOL_RESULT_OK" }],
					},
				},
			];

			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "INTENTIONAL_TOOL_RESULT_OK",
				summarySource: "subagent",
			});
		});

		void it("falls back to the last meaningful tool result when assistant only calls subagent_done", () => {
			const entries = [
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "bash",
						content: [{ type: "text", text: "Actual child output." }],
					},
				},
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", name: "subagent_done", arguments: {} }],
					},
				},
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "subagent_done",
						content: [{ type: "text", text: "Shutting down subagent session." }],
					},
				},
			];

			assert.equal(findLastSubagentOutput(entries), "Actual child output.");
		});
	});

	void describe("appendBranchSummary", () => {
		void it("appends valid branch_summary entry", () => {
			const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
			const id = appendBranchSummary(file, "user-001", "asst-001", "The outline was created.");

			assert.ok(id, "should return an id");

			const lines = readFileSync(file, "utf8").trim().split("\n");
			assert.equal(lines.length, 4);

			const summary = JSON.parse(lines[3]);
			assert.equal(summary.type, "branch_summary");
			assert.equal(summary.id, id);
			assert.equal(summary.parentId, "user-001");
			assert.equal(summary.fromId, "asst-001");
			assert.equal(summary.summary, "The outline was created.");
			assert.ok(summary.timestamp);
		});

		void it("uses branchPointId as fromId fallback", () => {
			const file = createSessionFile(dir, [SESSION_HEADER]);
			appendBranchSummary(file, "branch-pt", null, "summary");

			const lines = readFileSync(file, "utf8").trim().split("\n");
			const summary = JSON.parse(lines[1]);
			assert.equal(summary.fromId, "branch-pt");
		});
	});

	void describe("copySessionFile", () => {
		void it("creates a copy with different path", () => {
			const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG]);
			const copyDir = join(dir, "copies");
			mkdirSync(copyDir, { recursive: true });
			const copy = copySessionFile(file, copyDir);

			assert.notEqual(copy, file);
			assert.ok(copy.endsWith(".jsonl"));
			assert.equal(readFileSync(copy, "utf8"), readFileSync(file, "utf8"));
		});
	});

	void describe("mergeNewEntries", () => {
		void it("appends new entries from source to target", () => {
			const sourceFile = join(dir, "merge-source.jsonl");
			const targetFile = join(dir, "merge-target.jsonl");
			writeFileSync(
				sourceFile,
				`${[SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((e) => JSON.stringify(e)).join("\n")}\n`,
			);
			writeFileSync(targetFile, `${[SESSION_HEADER, USER_MSG].map((e) => JSON.stringify(e)).join("\n")}\n`);

			const merged = mergeNewEntries(sourceFile, targetFile, 2);
			assert.equal(merged.length, 1);
			assert.equal(idOf(merged[0]), "asst-001");

			const targetLines = readFileSync(targetFile, "utf8").trim().split("\n");
			assert.equal(targetLines.length, 3);
		});

		void it("returns an empty array when there is nothing to merge", () => {
			const sourceFile = createSessionFile(dir, [SESSION_HEADER, USER_MSG]);
			const targetFile = join(dir, "merge-empty-target.jsonl");
			writeFileSync(targetFile, readFileSync(sourceFile, "utf8"));

			assert.deepEqual(mergeNewEntries(sourceFile, targetFile, 2), []);
			assert.equal(readFileSync(targetFile, "utf8"), readFileSync(sourceFile, "utf8"));
		});
	});

	void describe("findLastSubagentOutputWithSource tool-result skips", () => {
		void it("skips subagent_message results (receipts) and reports the earlier real tool result", () => {
			const entries = [
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "bash",
						content: [{ type: "text", text: "Actual child output." }],
					},
				},
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: SUBAGENT_MESSAGE_TOOL_NAME,
						content: [{ type: "text", text: "Accepted by parent (working). Message id: m-1a2b3c4d." }],
					},
				},
			];

			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "Actual child output.",
				summarySource: "subagent",
			});
		});

		void it("returns null when only textless tool results exist", () => {
			const entries = [
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "bash",
						content: [{ type: "text", text: "" }],
					},
				},
			];

			assert.equal(findLastSubagentOutputWithSource(entries), null);
		});
	});
});
