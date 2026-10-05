import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type CompletedRuntimeArgs,
	compactStats,
	completedRuntimeSection,
	readCompletedSessionStats,
	recoverResultDetails,
	recoverSummary,
} from "../../src/tools/overlay/completed-session.ts";
import { afterEach, assert, createTestDir, describe, it } from "../support/index.ts";

let dir: string | undefined;

afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

/** Write a session as JSONL lines under a fresh temp dir and return its path. */
function writeSession(name: string, lines: unknown[]): string {
	dir ??= createTestDir();
	const sessionFile = join(dir, name);

	writeFileSync(sessionFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

	return sessionFile;
}

const usage = (extra: Record<string, number>) => ({ input: 10, output: 5, ...extra });

void describe("readCompletedSessionStats", () => {
	void it("counts roles, tool calls and snapshots the latest usage", () => {
		const sessionFile = writeSession("child.jsonl", [
			{ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "go" }] } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "working" },
						{ type: "toolCall", id: "t1", name: "read_file" },
					],
					model: "prov/model-a",
					provider: "prov",
					usage: usage({ totalTokens: 15 }),
				},
			},
			{
				type: "message",
				message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "ok" }] },
			},
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "done" }],
					model: "prov/model-b",
					provider: "prov",
					usage: usage({ cacheRead: 3, totalTokens: 28 }),
				},
			},
			"not-json-object",
		]);

		const stats = readCompletedSessionStats(sessionFile);

		assert.deepEqual(stats, {
			messages: 3,
			toolUses: 2,
			contextTokens: 28,
			inputTokens: 20,
			outputTokens: 10,
			model: "prov/model-b",
			provider: "prov",
		});
	});

	void it("counts only entries after the subagent launch marker", () => {
		const markedFile = writeSession("marked.jsonl", [
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "inherited" }] } },
			{ type: "custom", customType: "pi-subagents_launch_metadata" },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "own work" }] } },
		]);

		const stats = readCompletedSessionStats(markedFile);

		assert.equal(stats?.messages, 1);
	});

	void it("returns undefined without a session file or for an unreadable one", () => {
		assert.equal(readCompletedSessionStats(undefined), undefined);
		dir ??= createTestDir();
		assert.equal(readCompletedSessionStats(join(dir, "missing.jsonl")), undefined);
	});

	void it("falls back to summed usage parts when totalTokens is absent", () => {
		const summedFile = writeSession("summed.jsonl", [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "done" }],
					usage: { input: 7, output: 2, cacheRead: 1, cacheWrite: 4 },
				},
			},
		]);

		const stats = readCompletedSessionStats(summedFile);

		assert.equal(stats?.contextTokens, 14);
	});
});

void describe("compactStats", () => {
	void it("renders message, tool and context counts", () => {
		assert.deepEqual(compactStats({ messages: 3, toolUses: 1, contextTokens: 2500, inputTokens: 0, outputTokens: 0 }), [
			"3 msg",
			"1 tool",
			"2.5K ctx",
		]);
		assert.deepEqual(compactStats({ messages: 3, toolUses: 2, contextTokens: 0, inputTokens: 0, outputTokens: 0 }), [
			"3 msg",
			"2 tools",
		]);
	});

	void it("falls back to the run's output tokens when no session stats exist", () => {
		assert.deepEqual(compactStats(undefined), []);
		assert.deepEqual(compactStats(undefined, 512), ["512 output"]);
		assert.deepEqual(
			compactStats({ messages: 0, toolUses: 0, contextTokens: 0, inputTokens: 0, outputTokens: 0 }, 512),
			["512 output"],
		);
	});
});

void describe("completedRuntimeSection", () => {
	const base: CompletedRuntimeArgs = { status: "completed" };

	void it("renders every present row in fixed order", () => {
		const section = completedRuntimeSection({
			...base,
			elapsed: 12,
			exitCode: 0,
			sessionFile: "/tmp/child.jsonl",
			stats: { messages: 4, toolUses: 2, contextTokens: 2500, inputTokens: 900, outputTokens: 120 },
		});

		assert.deepEqual(section, {
			title: "Execution",
			fields: [
				{ label: "status", value: "completed" },
				{ label: "elapsed", value: "12s" },
				{ label: "exit", value: "0" },
				{ label: "messages", value: "4" },
				{ label: "tool calls", value: "2" },
				{ label: "context tokens", value: "2.5K" },
				{ label: "input tokens", value: "900" },
				{ label: "output tokens", value: "120" },
				{ label: "session", value: "/tmp/child.jsonl" },
			],
		});
	});

	void it("omits the session row when the path is an empty string", () => {
		const section = completedRuntimeSection({ ...base, sessionFile: "" });

		assert.deepEqual(section.fields, [{ label: "status", value: "completed" }]);
	});

	void it("drops absent rows and prefers stats output tokens over the run fallback", () => {
		const section = completedRuntimeSection({
			...base,
			outputTokens: 55,
			stats: { messages: 0, toolUses: 0, contextTokens: 0, inputTokens: 0, outputTokens: 7 },
		});

		assert.deepEqual(section, {
			title: "Execution",
			fields: [
				{ label: "status", value: "completed" },
				{ label: "output tokens", value: "7" },
			],
		});
	});

	void it("uses the run output tokens when stats carry none", () => {
		const section = completedRuntimeSection({
			...base,
			outputTokens: 55,
			stats: { messages: 0, toolUses: 0, contextTokens: 0, inputTokens: 0, outputTokens: 0 },
		});

		assert.deepEqual(section.fields, [
			{ label: "status", value: "completed" },
			{ label: "output tokens", value: "55" },
		]);
	});
});

void describe("recoverResultDetails", () => {
	void it("reads the full details payload", () => {
		const details = recoverResultDetails({
			type: "custom_message",
			customType: "subagent_result",
			details: {
				id: "run-1",
				name: "auth-scout",
				agent: "scout",
				status: "failed",
				exitCode: 2,
				elapsed: 8,
				sessionFile: "/tmp/auth-scout.jsonl",
				errorMessage: "boom",
			},
		});

		assert.deepEqual(details, {
			id: "run-1",
			name: "auth-scout",
			agent: "scout",
			status: "failed",
			exitCode: 2,
			elapsed: 8,
			sessionFile: "/tmp/auth-scout.jsonl",
			errorMessage: "boom",
		});
	});

	void it("falls back to the exit code when the status is not a known one", () => {
		const completed = recoverResultDetails({
			type: "custom_message",
			customType: "subagent_result",
			details: { name: "scout", status: "weird", exitCode: 0 },
		});

		const failed = recoverResultDetails({
			type: "custom_message",
			customType: "subagent_result",
			details: { name: "scout", status: "weird", exitCode: 3 },
		});

		assert.equal(completed?.status, "completed");
		assert.equal(failed?.status, "failed");
		assert.equal(failed?.id, "scout");
	});

	void it("reads details nested in the entry message", () => {
		const details = recoverResultDetails({
			type: "custom_message",
			customType: "subagent_result",
			message: { details: { id: "run-9", name: "scout", status: "cancelled" } },
		});

		assert.equal(details?.status, "cancelled");
	});

	void it("rejects other entry types and entries without a usable name", () => {
		assert.equal(recoverResultDetails({ type: "message", customType: "subagent_result" }), undefined);
		assert.equal(recoverResultDetails({ type: "custom_message", customType: "other" }), undefined);
		assert.equal(recoverResultDetails({ type: "custom_message", customType: "subagent_result" }), undefined);
		assert.equal(
			recoverResultDetails({ type: "custom_message", customType: "subagent_result", details: { status: "failed" } }),
			undefined,
		);
	});
});

void describe("recoverSummary", () => {
	void it("strips the header and the session footer from persisted content", () => {
		const summary = recoverSummary({
			type: "custom_message",
			customType: "subagent_result",
			content:
				"Sub-agent scout completed (exit code 0).\n\nScout summary here\n\nSession: /tmp/scout.jsonl\nResume: pi --session /tmp/scout.jsonl",
		});

		assert.equal(summary, "Scout summary here");
	});

	void it("keeps the first line when the content has no blank-line body", () => {
		assert.equal(
			recoverSummary({ type: "custom_message", customType: "subagent_result", content: "single line" }),
			"single line",
		);
	});

	void it("falls back to a completed label for empty content", () => {
		assert.equal(recoverSummary({ type: "custom_message", customType: "subagent_result" }), "completed");
	});
});
