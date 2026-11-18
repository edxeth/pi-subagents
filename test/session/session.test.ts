import {
	ASSISTANT_MSG,
	ASSISTANT_MSG_2,
	after,
	assert,
	before,
	createSessionFile,
	createTestDir,
	describe,
	it,
	join,
	MODEL_CHANGE,
	rmSync,
	SESSION_HEADER,
	TOOL_RESULT,
	USER_MSG,
	writeFileSync,
} from "../support/index.ts";
import {
	findLastSubagentOutputWithSource,
	findLatestAssistantContextSnapshot,
	getEntryCount,
	getLeafId,
	getNewEntries,
} from "../support/project.ts";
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

	void describe("findLastSubagentOutputWithSource: final assistant message", () => {
		void it("finds last assistant text", () => {
			const entries = [USER_MSG, ASSISTANT_MSG, ASSISTANT_MSG_2];
			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "Updated outline with details.",
				summarySource: "subagent",
			});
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

			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "First line\nSecond line",
				summarySource: "subagent",
			});
		});

		void it("prefers the last assistant text over a later tool result", () => {
			const entries = [ASSISTANT_MSG, TOOL_RESULT];
			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "Here is my outline...",
				summarySource: "subagent",
			});
		});

		void it("returns null when no assistant messages", () => {
			const entries = [USER_MSG];
			assert.equal(findLastSubagentOutputWithSource(entries), null);
		});

		void it("returns null for empty array", () => {
			assert.equal(findLastSubagentOutputWithSource([]), null);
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
			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "Real summary content.",
				summarySource: "subagent",
			});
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
			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "Subagent error: Anthropic 529 Overloaded after 3 retries",
				summarySource: "runtime",
			});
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

			assert.deepEqual(findLastSubagentOutputWithSource([msg]), {
				summary: "Here is partial output.",
				summarySource: "subagent",
			});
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

			assert.deepEqual(findLastSubagentOutputWithSource([earlierStatus, msg]), {
				summary: "Subagent error",
				summarySource: "runtime",
			});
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

			assert.deepEqual(findLastSubagentOutputWithSource([earlierStatus, finalLengthStop]), {
				summary: "Subagent stopped before producing a result (stopReason: length)",
				summarySource: "runtime",
			});
		});
	});

	void describe("findLatestAssistantContextSnapshot", () => {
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

			assert.deepEqual(findLatestAssistantContextSnapshot(entries), { contextTokens: 145_000 });
		});
	});

	void describe("findLastSubagentOutputWithSource: assistant output and tool-result fallback", () => {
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

			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "Final assistant summary.",
				summarySource: "subagent",
			});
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

			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "Subagent stopped before producing a result (stopReason: length)",
				summarySource: "runtime",
			});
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

			assert.deepEqual(findLastSubagentOutputWithSource(entries), {
				summary: "Actual child output.",
				summarySource: "subagent",
			});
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
