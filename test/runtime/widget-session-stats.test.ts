// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SubagentWidgetManager } from "../../src/runtime/widget.ts";
import type { RunningSubagent } from "../../src/types.ts";

function writeSession(dir: string, entries: unknown[], name = "child"): string {
	const sessionFile = join(dir, `${name}.jsonl`);
	writeFileSync(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

	return sessionFile;
}

/** Minimal running agent over a real session file. */
function sessionAgent(sessionFile: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
		id: "child-stats",
		name: "Stats",
		agent: "scout",
		task: "Collect stats",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		blocking: false,
		async: true,
		startTime: Date.now(),
		sessionFile,
		...overrides,
	};
}

/** A stopped assistant turn: the stopReason the activity label maps from. */
function stoppedTurnEntry(stopReason: string, errorMessage?: string) {
	const message = {
		role: "assistant",
		content: [{ type: "text", text: `stopped (${stopReason})` }],
		stopReason,
	};

	if (errorMessage) return { type: "message", message: { ...message, errorMessage } };

	return { type: "message", message };
}

void describe("widget transcript-derived stats", () => {
	void it("sums usage parts when the snapshot total is absent", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-parts-"));

		const sessionFile = writeSession(dir, [
			{
				type: "message",
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "test-model",
					usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
					content: [{ type: "text", text: "part sums" }],
				},
			},
		]);

		try {
			const running = sessionAgent(sessionFile);
			new SubagentWidgetManager(() => [running]).refreshRunningSubagentStateForTest(running);

			assert.equal(running.totalTokens, 100);
			assert.equal(running.contextTokens, 100);
			assert.equal(running.lastAssistantText, "part sums");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("maps stopped turns to their activity labels", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-stopped-"));

		const aborted = sessionAgent(writeSession(dir, [stoppedTurnEntry("aborted")], "aborted"));
		const failed = sessionAgent(writeSession(dir, [stoppedTurnEntry("error", "disk full\nstack omitted")], "failed"));
		const bareError = sessionAgent(writeSession(dir, [stoppedTurnEntry("error")], "bare"));

		try {
			const widget = new SubagentWidgetManager(() => [aborted, failed, bareError]);
			widget.refreshRunningSubagentStateForTest(aborted);
			widget.refreshRunningSubagentStateForTest(failed);
			widget.refreshRunningSubagentStateForTest(bareError);

			assert.equal(aborted.activity, "interrupted");
			assert.equal(failed.activity, "error: disk full");
			assert.equal(bareError.activity, "error");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("counts null and missing messages as messages and tracks pending tool calls", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-pending-"));

		const sessionFile = writeSession(dir, [
			{
				type: "message",
				message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash" }] },
			},
			// Both message-typed entries without a message object count as messages.
			{ type: "message" },
			{ type: "message", message: null },
		]);

		try {
			const running = sessionAgent(sessionFile);
			new SubagentWidgetManager(() => [running]).refreshRunningSubagentStateForTest(running);

			assert.equal(running.messageCount, 3);
			assert.equal(running.pendingToolCount, 1);
			assert.equal(running.activity, "running command…");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("resolves pending calls only from results after the last assistant", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-resolved-"));

		const sessionFile = writeSession(dir, [
			{
				type: "message",
				message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash" }] },
			},
			{
				type: "message",
				message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "ok" }] },
			},
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "t2", name: "sed" },
						{ type: "toolCall", id: "t3", name: 42 },
					],
				},
			},
			// After the last assistant: t2 resolves, a non-string id is ignored,
			// a message entry without a message still counts, and a non-message
			// entry is skipped entirely.
			{
				type: "message",
				message: { role: "toolResult", toolCallId: "t2", content: [] },
			},
			{ type: "message", message: { role: "toolResult", toolCallId: 7 } },
			{ type: "message" },
			{ type: "custom", customType: "pi-subagents_test_probe" },
		]);

		try {
			const running = sessionAgent(sessionFile);
			new SubagentWidgetManager(() => [running]).refreshRunningSubagentStateForTest(running);

			assert.equal(running.toolUses, 3, "every tool result is a tool use, not a message");
			assert.equal(running.messageCount, 3);
			// t3 stays pending; its non-string name renders as the neutral label.
			assert.equal(running.pendingToolCount, 1);
			assert.equal(running.activity, "tool…");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("summarizes sessions whose last assistant has no tool-call content", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-nocontent-"));

		const noContent = sessionAgent(
			writeSession(
				dir,
				[
					{ type: "message", message: { role: "user", content: [{ type: "text", text: "go" }] } },
					{ type: "message", message: { role: "assistant" } },
				],
				"no-content",
			),
		);

		const userOnly = sessionAgent(writeSession(dir, [{ type: "message", message: { role: "user" } }], "user-only"), {
			id: "child-user-only",
		});

		try {
			const widget = new SubagentWidgetManager(() => [noContent, userOnly]);
			widget.refreshRunningSubagentStateForTest(noContent);
			widget.refreshRunningSubagentStateForTest(userOnly);

			assert.equal(noContent.messageCount, 2);
			assert.equal(noContent.pendingToolCount, 0);
			assert.equal(noContent.lastAssistantText, "");
			assert.equal(noContent.activity, "thinking…");

			assert.equal(userOnly.messageCount, 1);
			assert.equal(userOnly.pendingToolCount, 0);
			assert.equal(userOnly.totalTokens, 0);
			assert.equal(userOnly.activity, "thinking…");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("parses only up to the first malformed line", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-truncated-parse-"));
		const sessionFile = join(dir, "child.jsonl");

		const good = JSON.stringify({
			type: "message",
			message: { role: "assistant", usage: { totalTokens: 11 }, content: [{ type: "text", text: "first" }] },
		});

		const later = JSON.stringify({
			type: "message",
			message: { role: "assistant", usage: { totalTokens: 99 }, content: [{ type: "text", text: "lost" }] },
		});

		writeFileSync(sessionFile, `${good}\n{"type":"message","message":\n${later}\n`);

		try {
			const running = sessionAgent(sessionFile);
			new SubagentWidgetManager(() => [running]).refreshRunningSubagentStateForTest(running);

			assert.equal(running.messageCount, 1);
			assert.equal(running.totalTokens, 11);
			assert.equal(running.lastAssistantText, "first");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/** One content block as the guard-rail fixtures write it. */
interface GuardContentBlock {
	type: string;
	text?: string | number;
	id?: string | number;
	name?: string;
}

/** An assistant transcript whose content is either proper blocks or a corrupt shape. */
function writeGuardSession(
	dir: string,
	name: string,
	content: GuardContentBlock[] | { len: number },
	usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
): string {
	const base = { role: "assistant", content };
	const message = usage === undefined ? base : { ...base, usage };

	return writeSession(dir, [{ type: "message", message }], name);
}

void describe("widget transcript guard rails", () => {
	void it("sums only the present usage parts", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-usage-parts-"));
		const inputOnly = sessionAgent(writeGuardSession(dir, "in", [{ type: "text", text: "a" }], { input: 10 }));
		const outputOnly = sessionAgent(writeGuardSession(dir, "out", [{ type: "text", text: "b" }], { output: 20 }));

		try {
			const widget = new SubagentWidgetManager(() => [inputOnly, outputOnly]);
			widget.refreshRunningSubagentStateForTest(inputOnly);
			widget.refreshRunningSubagentStateForTest(outputOnly);

			assert.equal(inputOnly.totalTokens, 10);
			assert.equal(outputOnly.totalTokens, 20);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("keeps the last assistant snapshot past later user messages", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-user-late-"));

		const file = writeSession(dir, [
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "real answer" }] } },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "following up" }] } },
		]);

		const running = sessionAgent(file);

		try {
			new SubagentWidgetManager(() => [running]).refreshRunningSubagentStateForTest(running);

			assert.equal(running.lastAssistantText, "real answer");
			assert.equal(running.messageCount, 2);
			assert.equal(running.pendingToolCount, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("treats non-array assistant content as textless and call-free", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-badcontent-"));
		const objectContent = sessionAgent(writeGuardSession(dir, "obj", { len: 3 }));
		const ghostCall = sessionAgent(writeGuardSession(dir, "ghost", [{ type: "text", id: "ghost", text: "hi" }]));
		const badId = sessionAgent(writeGuardSession(dir, "badid", [{ type: "toolCall", id: 42, name: "bash" }]));

		try {
			const widget = new SubagentWidgetManager(() => [objectContent, ghostCall, badId]);
			widget.refreshRunningSubagentStateForTest(objectContent);
			widget.refreshRunningSubagentStateForTest(ghostCall);
			widget.refreshRunningSubagentStateForTest(badId);

			assert.equal(objectContent.activity, "thinking…");
			assert.equal(objectContent.pendingToolCount, 0);
			assert.equal(ghostCall.pendingToolCount, 0, "a text block is not a tool call even with an id");
			assert.equal(badId.pendingToolCount, 0, "a non-string tool-call id is ignored");
			assert.equal(badId.activity, "thinking…");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("joins only text blocks with string text", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-textblocks-"));

		const sneaky = sessionAgent(
			writeGuardSession(dir, "sneaky", [
				{ type: "text", text: "answer" },
				{ type: "toolCall", id: "t1", text: "sneaky" },
			]),
		);

		const numeric = sessionAgent(writeGuardSession(dir, "numeric", [{ type: "text", text: 42 }]));

		try {
			const widget = new SubagentWidgetManager(() => [sneaky, numeric]);
			widget.refreshRunningSubagentStateForTest(sneaky);
			widget.refreshRunningSubagentStateForTest(numeric);

			assert.equal(sneaky.lastAssistantText, "answer");
			assert.equal(numeric.lastAssistantText, "");
			assert.equal(numeric.activity, "thinking…");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
