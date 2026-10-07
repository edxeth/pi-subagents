import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SubagentWidgetManager } from "../../src/runtime/widget.ts";
import { extensionContext, recordingUi } from "../support/extension-context.ts";
import { rendererTheme } from "../support/theme.ts";
import { describeActivity, firstNonEmptyLine, formatCompactCount } from "../../src/runtime/widget-format.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { writeVerifiedRunManifest, type VerifiedRunManifest } from "../../src/vf/run/types.ts";

const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function stripAnsi(text: string): string {
	return text.replace(ANSI_SGR, "");
}

/** The run directory a verified fixture produced. */
interface BuiltVerifiedRun {
	runDir: string;
}

/** The assistant transcript entry shape a candidate session carries. */
interface CandidateSessionMessage {
	role: string;
	provider: string;
	model: string;
	usage?: { totalTokens: number };
	content: Array<{ type: string; text: string }>;
}

/** Persist one candidate session transcript; `usage` is omitted when absent. */
function writeCandidateSession(file: string, usage?: { totalTokens: number }, toolUse = false): void {
	const message: CandidateSessionMessage = {
		role: "assistant",
		provider: "openai-cpa",
		model: "openai-cpa/gpt-5.6-luna",
		content: [{ type: "text", text: "working on the fix" }],
	};

	if (usage) message.usage = usage;

	const call = {
		type: "message",
		message: {
			role: "assistant",
			provider: "openai-cpa",
			model: "openai-cpa/gpt-5.6-luna",
			content: [{ type: "toolCall", id: "c1", name: "bash" }],
		},
	};

	const result = {
		type: "message",
		message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "ok" }] },
	};

	const entries = toolUse ? [call, result, { type: "message", message }] : [{ type: "message", message }];

	writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

function buildVerifiedRun(options: {
	state: VerifiedRunManifest["state"];
	candidates: Array<{
		settled?: boolean;
		exitCode?: number | null;
		/** Written verbatim as the manifest exitCode; wins over `exitCode` defaults. */
		rawExitCode?: number | null;
		usage?: { totalTokens: number };
		/** Give the candidate a resolved tool call so its stats carry a tool use. */
		toolUse?: boolean;
	}>;
}): BuiltVerifiedRun {
	const parent = mkdtempSync(join(tmpdir(), "widget-vf-"));
	const runId = `vf-test-${Math.random().toString(16).slice(2, 8)}`;
	const runDir = join(parent, runId);
	mkdirSync(runDir, { recursive: true });

	const sessions = options.candidates.map((candidate, index) => {
		const file = join(runDir, `w${index + 1}.jsonl`);
		writeCandidateSession(file, candidate.usage, candidate.toolUse);

		return file;
	});

	const now = new Date().toISOString();
	writeVerifiedRunManifest(runDir, {
		version: 2,
		runId,
		createdAt: now,
		updatedAt: now,
		state: options.state,
		leaseId: "lease",
		lease: null,
		request: {
			kind: "verified-fanout",
			name: "vf-run",
			title: "VF run",
			piCommand: "pi",
			piCommandArgs: [],
			taskArtifact: join(runDir, "task.md"),
			taskPrompt: "do the thing",
			sourceRepo: parent,
			baseCommit: "deadbeef",
			agent: "vf-worker",
			candidateCount: options.candidates.length,
			candidates: options.candidates.map((_, index) => ({
				index: index + 1,
				sessionFile: sessions[index],
				worktree: join(parent, `w${index + 1}`),
				internalBranch: `vf/${runId}/w${index + 1}`,
				args: [],
				env: {},
				launchEntryCount: 0,
			})),
			verifier: { model: "deepseek-v4-flash", thinking: null, env: {}, criteriaPath: "/tmp/c.md" },
			env: {},
			parentSessionId: null,
			createdAt: now,
		},
		candidates: options.candidates.map((candidate, index) => ({
			index: index + 1,
			pid: 1000 + index,
			pgid: 1000 + index,
			startedAt: now,
			exitCode:
				candidate.rawExitCode !== undefined
					? candidate.rawExitCode
					: candidate.settled
						? (candidate.exitCode ?? 0)
						: null,
			exitSignal: null,
			settled: candidate.settled ?? false,
		})),
		result: null,
	});

	return { runDir };
}

/** A verified fan-out parent watching one candidate. */
function verifiedAgent(runDir: string): RunningSubagent {
	return {
		id: "vf-1",
		name: "vf-demo",
		agent: "vf-worker",
		task: "Fix the stats tests",
		title: "Fix stats tests",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "continue",
		blocking: false,
		async: true,
		startTime: Date.now() - 1000,
		sessionFile: join(runDir, "w1.jsonl"),
		modelContextWindow: 372_000,
		verifiedRunDir: runDir,
		verifiedRunId: "vf-test",
	};
}

function makeRunningSubagent(index: number): RunningSubagent {
	return {
		id: `child-${index}`,
		name: `Child ${index}`,
		agent: "scout",
		task: `Inspect area ${index}`,
		title: `Area ${index} review`,
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		blocking: false,
		async: true,
		startTime: Date.now(),
		sessionFile: `/tmp/child-${index}.jsonl`,
		activity: "reading",
	};
}

void describe("widget manager direct module tests", () => {
	void it("renders nothing when no subagents are running", () => {
		const widget = new SubagentWidgetManager(() => []);
		assert.deepEqual(widget.renderForTest(), []);
	});

	void it("renders the updated agent summary layout", () => {
		const running: RunningSubagent = {
			id: "child-1",
			name: "Research",
			agent: "researcher",
			task: "Inspect the auth module for session handling and return a concise report.",
			title: "Auth session review",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now() - 1500,
			sessionFile: "/tmp/child-1.jsonl",
			messageCount: 3,
			toolUses: 1,
			pendingToolCount: 1,
			activity: "reading auth module",
			modelRef: "zai-messages/glm-5.1:high",
		};

		const widget = new SubagentWidgetManager(() => [running]);
		const lines = widget.renderForTest(120).join("\n");

		assert.match(lines, /^● Agents · 1 running · 1\.5s/m);
		assert.match(lines, /^└─ ◜ Research \[researcher\]/m);
		assert.doesNotMatch(lines, /└─ [-\\|/] Research \[researcher\]/);
		assert.match(lines, /1 tool use/);
		assert.doesNotMatch(lines, /3 messages/);
		assert.match(lines, /Auth session review · zai-messages\/glm-5\.1:high/);
		assert.doesNotMatch(lines, /return a concise report/);
		assert.match(lines, /reading auth module/);
		assert.doesNotMatch(lines, /\[detached\]/);
	});

	void it("renders widget lines without exceeding the terminal width", () => {
		const running: RunningSubagent = {
			id: "child-1",
			name: "Research",
			agent: "researcher",
			task: "Inspect a module with a deliberately long description for truncation.",
			title: "A deliberately long title that should be truncated inside padded width",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-1.jsonl",
			activity: "reading a very long module path and summarizing relevant details",
		};

		const widget = new SubagentWidgetManager(() => [running]);
		const lines = widget.renderForTest(32);

		assert.ok(lines.length > 0);
		assert.ok(lines.every((line) => stripAnsi(line).length <= 32));
	});

	void it("shows a singular overflow hint with the subagent TUI shortcut", () => {
		const agents = Array.from({ length: 3 }, (_, index) => makeRunningSubagent(index + 1));
		const widget = new SubagentWidgetManager(() => agents);
		const lines = widget.renderForTest();

		assert.ok(lines.length <= 10);
		assert.equal(lines.at(-1), "... (+1 more subagent — Alt+S to show all)");
	});

	void it("shows a plural overflow hint with the hidden subagent count", () => {
		const agents = Array.from({ length: 7 }, (_, index) => makeRunningSubagent(index + 1));
		const widget = new SubagentWidgetManager(() => agents);
		const lines = widget.renderForTest();

		assert.ok(lines.length <= 10);
		assert.equal(lines.at(-1), "... (+5 more subagents — Alt+S to show all)");
	});

	void it("uses native totalTokens and caps ctx at 100%", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-test-"));
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "anthropic/test-model",
					usage: { totalTokens: 150, input: 120, output: 40 },
					content: [{ type: "text", text: "Done" }],
				},
			})}\n`,
		);

		const running: RunningSubagent = {
			id: "child-ctx",
			name: "Ctx",
			agent: "researcher",
			task: "Check usage",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile,
			modelContextWindow: 100,
		};

		const widget = new SubagentWidgetManager(() => [running]);
		widget.refreshRunningSubagentStateForTest(running);

		assert.equal(running.contextLabel, "150/100 ctx (100.0%)");
	});

	void it("ignores inherited fork history before subagent launch metadata", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-fork-test-"));
		const sessionFile = join(dir, "forked-child.jsonl");

		const entries = [
			{
				type: "message",
				message: {
					role: "assistant",
					provider: "openai",
					model: "openai/parent",
					usage: { totalTokens: 1_000_000 },
					content: [{ type: "toolCall", id: "parent-call", name: "bash" }],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "parent-call",
					content: [{ type: "text", text: "parent result" }],
				},
			},
			{
				type: "custom",
				customType: "pi-subagents_launch_metadata",
				data: { name: "forked-child" },
			},
			{
				type: "message",
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "anthropic/child",
					usage: { totalTokens: 25 },
					content: [{ type: "text", text: "child work" }],
				},
			},
		];

		writeFileSync(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

		const running: RunningSubagent = {
			id: "forked-child",
			name: "Forked",
			agent: "reviewer",
			task: "Review fork stats",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile,
		};

		const widget = new SubagentWidgetManager(() => [running]);
		widget.refreshRunningSubagentStateForTest(running);

		assert.equal(running.toolUses, 0);
		assert.equal(running.totalTokens, 25);
		assert.equal(running.lastAssistantText, "child work");
	});
});

void describe("verified fan-out widget rows", () => {
	void it("renders one enumerated row per candidate with per-candidate stats", () => {
		const { runDir } = buildVerifiedRun({
			state: "running",
			candidates: [{ settled: true, exitCode: 0, usage: { totalTokens: 7400 } }, { usage: { totalTokens: 5100 } }],
		});

		const widget = new SubagentWidgetManager(() => [verifiedAgent(runDir)]);
		const lines = widget.renderForTest().map(stripAnsi).join("\n");

		const raw = widget.renderForTest().map(stripAnsi);
		const attempt1 = raw.find((line) => line.includes("attempt 1"));
		const attempt2 = raw.find((line) => line.includes("attempt 2"));

		assert.match(lines, /vf-demo \[vf-worker\] · 2 attempts · running/);
		assert.match(lines, /attempt 1 · done/);
		assert.match(lines, /attempt 2 ·/);
		assert.match(lines, /7\.4K\/372K ctx/);
		assert.match(lines, /working on the fix/);
		// A running group has no verifier row, and the tree closes on the last row.
		assert.doesNotMatch(lines, /verifier/);
		assert.match(attempt1 ?? "", /├─ attempt 1/);
		assert.match(attempt2 ?? "", /└─ attempt 2/);
	});

	void it("shows the verifier row while traces are ranked", () => {
		const { runDir } = buildVerifiedRun({
			state: "verifying",
			candidates: [{ settled: true }, { settled: true }, { settled: true }],
		});

		const widget = new SubagentWidgetManager(() => [verifiedAgent(runDir)]);
		const lines = widget.renderForTest().map(stripAnsi).join("\n");

		assert.match(lines, /3 attempts · verifying/);
		assert.match(lines, /verifier · ranking 3 traces/);
		assert.match(lines, /attempt 3 · done/);
	});

	void it("truncates candidate rows within the widget budget with an overflow hint", () => {
		const { runDir } = buildVerifiedRun({
			state: "running",
			candidates: Array.from({ length: 12 }, () => ({})),
		});

		const widget = new SubagentWidgetManager(() => [verifiedAgent(runDir)]);
		const lines = widget.renderForTest().map(stripAnsi);

		assert.ok(lines.length <= 10, `widget must stay within budget: ${lines.length}`);
		assert.match(lines.join("\n"), /\(\+\d+ more attempts\)/);
		assert.equal(lines.at(-1), "... — Alt+S to show all", "one hint for the whole widget");
		assert.match(lines.join("\n"), /attempt 1 ·/);

		// Rows were cut, so every visible attempt row keeps the open connector.
		for (const line of lines) {
			if (/attempt \d+ ·/.test(line)) assert.match(line, /├─ attempt/);
		}
	});

	void it("renders a verified group next to an ordinary agent", () => {
		const { runDir } = buildVerifiedRun({ state: "running", candidates: [{}, {}] });
		const ordinary = makeRunningSubagent(9);
		const widget = new SubagentWidgetManager(() => [ordinary, verifiedAgent(runDir)]);
		const lines = widget.renderForTest().map(stripAnsi).join("\n");

		assert.match(lines, /Child 9 \[scout\]/);
		assert.match(lines, /2 attempts · running/);
		assert.match(lines, /attempt 2 ·/);
	});

	void it("renders a mixed batch: ordinary agents and verified groups side by side", () => {
		const { runDir } = buildVerifiedRun({
			state: "verifying",
			candidates: [
				{ settled: true, usage: { totalTokens: 9100 } },
				{ usage: { totalTokens: 4200 } },
				{ usage: { totalTokens: 6600 } },
			],
		});

		const ordinaryA = makeRunningSubagent(1);
		ordinaryA.activity = "searching 3 patterns…";
		const ordinaryB = makeRunningSubagent(2);
		const widget = new SubagentWidgetManager(() => [ordinaryA, verifiedAgent(runDir), ordinaryB]);
		const lines = widget.renderForTest().map(stripAnsi);

		assert.match(lines.join("\n"), /● Agents · 3 running/);
		assert.match(lines.join("\n"), /Child 1 \[scout\]/);
		assert.match(lines.join("\n"), /3 attempts · verifying/);
		assert.match(lines.join("\n"), /attempt 1 · done · 9\.1K\/372K ctx/);
		assert.match(lines.join("\n"), /verifier · ranking 3 traces…/);
		// Two ordinary agents (3 lines each) plus the 5-line group exceed the
		// budget: Child 2 folds into the single trailing hint.
		assert.doesNotMatch(lines.join("\n"), /Child 2 \[scout\]/);
		assert.equal(
			lines.filter((line) => line.includes("Alt+S")).length,
			1,
			"exactly one Alt+S hint for the whole widget",
		);
		assert.equal(lines.at(-1), "... (+1 more subagent — Alt+S to show all)");
	});

	void it("keeps the widget budget with several concurrent verified runs", () => {
		const runDirs = [1, 2, 3].map(
			() =>
				buildVerifiedRun({
					state: "verifying",
					candidates: [{ settled: true }, { settled: true }, { settled: true }],
				}).runDir,
		);

		const agents = runDirs.map((runDir) => verifiedAgent(runDir));
		const widget = new SubagentWidgetManager(() => agents);
		const lines = widget.renderForTest().map(stripAnsi);

		assert.ok(lines.length <= 10, `widget must stay within budget: ${lines.length}\n${lines.join("\n")}`);
		assert.match(lines.join("\n"), /attempt 1 · done/);
		assert.match(lines.at(-1) ?? "", /\(\+1 more subagent — Alt\+S to show all\)/);
	});
});

void describe("widget format helpers", () => {
	void it("describeActivity names each tool action once and counts repeats", () => {
		assert.equal(describeActivity(["read"]), "reading…");
		assert.equal(describeActivity(["read", "bash"]), "reading…, running command…");
		assert.equal(describeActivity(["read", "read"]), "reading 2 files…");
		assert.equal(describeActivity(["grep", "grep", "grep"]), "searching 3 patterns…");
		assert.equal(describeActivity(["custom-tool", "custom-tool"]), "custom-tool 2 files…");
	});

	void it("describeActivity falls back to the response preview, then to thinking", () => {
		assert.equal(describeActivity([], "  \n  hard at work  \n"), "hard at work");
		assert.equal(describeActivity([]), "thinking…");
		assert.equal(describeActivity([], "   "), "thinking…");
		const long = "x".repeat(100);
		const preview = describeActivity([], long);

		assert.equal(preview.length, 81);
		assert.ok(preview.endsWith("…"));
	});

	void it("firstNonEmptyLine skips blank lines, trims, and truncates at the cap", () => {
		assert.equal(firstNonEmptyLine("\n \nsecond\nthird"), "second");
		assert.equal(firstNonEmptyLine("short"), "short");
		const truncated = firstNonEmptyLine("y".repeat(70));

		assert.equal(truncated.length, 61);
		assert.ok(truncated.endsWith("…"));
	});

	void it("formatCompactCount rounds to K and M without trailing zeros", () => {
		assert.equal(formatCompactCount(999), "999");
		assert.equal(formatCompactCount(1000), "1K");
		assert.equal(formatCompactCount(1500), "1.5K");
		assert.equal(formatCompactCount(1_000_000), "1M");
		assert.equal(formatCompactCount(2_340_000), "2.3M");
	});
});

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

void describe("widget session-derived stats", () => {
	void it("resolves the model context window through the registry", () => {
		const widget = new SubagentWidgetManager(() => []);

		// Without a bound context there is no registry to ask.
		assert.equal(widget.resolveModelContextWindow("openai/gpt-5.1"), undefined);
		assert.equal(widget.resolveModelContextWindow(undefined), undefined);

		widget.attachContext(extensionContext({ ui: recordingUi({ theme: rendererTheme() }) }));
		assert.equal(widget.resolveModelContextWindow(undefined), undefined, "no ref even with a registry");
		assert.equal(widget.resolveModelContextWindow("openai/gpt-5.1"), 400_000);
		// A thinking suffix is stripped before the lookup.
		assert.equal(widget.resolveModelContextWindow("openai/gpt-5.1:high"), 400_000);
		assert.equal(widget.resolveModelContextWindow("openai/missing-model"), undefined);
		// A providerless ref has no registry route.
		assert.equal(widget.resolveModelContextWindow("gpt-5.1"), undefined);
	});

	void it("renders and clears the widget through a bound UI context", () => {
		const { runDir } = buildVerifiedRun({ state: "running", candidates: [{}, {}] });
		const agents = [verifiedAgent(runDir)];
		const ui = recordingUi({ theme: rendererTheme() });
		const widget = new SubagentWidgetManager(() => [...agents]);
		widget.attachContext(extensionContext({ ui }));

		const rendered = ui.widgets.findLast((entry) => entry.key === "subagent-status");
		assert.ok(Array.isArray(rendered?.content));
		assert.match(rendered.content.map(stripAnsi).join("\n"), /2 attempts · running/);

		agents.length = 0;
		widget.update();
		const cleared = ui.widgets.findLast((entry) => entry.key === "subagent-status");
		assert.equal(cleared?.content, undefined);
	});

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

/** One assistant transcript line with a token total, for growth tests. */
function growthEntry(text: string, totalTokens: number): string {
	return JSON.stringify({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text }], usage: { totalTokens } },
	});
}

/** The widget render for a single-agent roster, ANSI-stripped. */
function renderOne(agent: RunningSubagent): string {
	return new SubagentWidgetManager(() => [agent]).renderForTest().map(stripAnsi).join("\n");
}

/** An assistant transcript message with optional model identity and usage. */
function assistant(fields: {
	provider?: string;
	model?: string;
	usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}) {
	return {
		role: "assistant",
		content: [{ type: "text", text: "work" }],
		...fields,
	};
}

void describe("widget hardening pins", () => {
	void it("renders a settled candidate's non-zero exit code", () => {
		const { runDir } = buildVerifiedRun({
			state: "running",
			candidates: [{ settled: true, rawExitCode: 3 }, { usage: { totalTokens: 500 } }],
		});

		const { runDir: nullExitDir } = buildVerifiedRun({
			state: "running",
			candidates: [{ settled: true, rawExitCode: null }],
		});

		const nullExit = new SubagentWidgetManager(() => [verifiedAgent(nullExitDir)])
			.renderForTest()
			.map(stripAnsi)
			.join("\n");

		assert.match(nullExit, /attempt 1 · done/, "a settled candidate with no exit code is done");

		const widget = new SubagentWidgetManager(() => [verifiedAgent(runDir)]);
		const lines = widget.renderForTest().map(stripAnsi).join("\n");

		assert.match(lines, /attempt 1 · exit 3/);
		assert.doesNotMatch(lines, /attempt 1 · done/);
		assert.match(lines, /attempt 2 ·/);
	});

	void it("renders ordinary stats segments only when the data is present", () => {
		const labelled = makeRunningSubagent(1);
		labelled.toolUses = 2;
		labelled.contextLabel = "12K/100K ctx (12.0%)";

		const snapshotted = makeRunningSubagent(2);
		snapshotted.contextTokens = 2500;

		const bare = makeRunningSubagent(3);
		bare.activity = undefined;

		const single = makeRunningSubagent(4);
		single.toolUses = 1;

		const oneToken = makeRunningSubagent(5);
		oneToken.contextTokens = 1;

		assert.match(renderOne(labelled), /2 tool uses · 12K\/100K ctx \(12\.0%\)/);
		assert.match(renderOne(snapshotted), /2\.5K tokens/);
		assert.doesNotMatch(renderOne(snapshotted), /ctx \(12\.0%\)/);

		const bareLines = renderOne(bare);
		assert.match(bareLines, /\[scout\]$/m);
		assert.doesNotMatch(bareLines, /tool use/);
		assert.doesNotMatch(bareLines, /tokens/);

		assert.match(renderOne(single), /1 tool use(?!s)/);
		// A one-token snapshot still renders its segment.
		assert.match(renderOne(oneToken), /1 tokens/);
	});

	void it("keeps hints out of renders that fit", () => {
		const { runDir } = buildVerifiedRun({ state: "running", candidates: [{}, {}] });

		const lines = new SubagentWidgetManager(() => [verifiedAgent(runDir), makeRunningSubagent(1)])
			.renderForTest()
			.map(stripAnsi);

		assert.doesNotMatch(lines.join("\n"), /Alt\+S/);
		assert.doesNotMatch(lines.join("\n"), /more (attempts|subagents?)\)/);
	});

	void it("skips rendering without a bound UI, and a bound UI refreshes real transcripts", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-noui-"));

		const file = writeSession(dir, [
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: assistant({ provider: "openai", model: "gpt-5.1", usage: { totalTokens: 12 } }) },
		]);

		const noUiAgent = sessionAgent(file, { id: "child-noui" });
		const ui = recordingUi({ theme: rendererTheme() });
		const widget = new SubagentWidgetManager(() => [noUiAgent]);
		widget.attachContext(extensionContext({ ui, hasUI: false }));
		widget.update();

		assert.equal(ui.widgets.length, 0);
		assert.equal(noUiAgent.messageCount, undefined, "no UI bound: transcripts are not read");

		// The production path: a bound UI context parses transcripts on update().
		const uiAgent = sessionAgent(file, { id: "child-ui" });
		const liveUi = recordingUi({ theme: rendererTheme() });
		const live = new SubagentWidgetManager(() => [uiAgent]);
		live.attachContext(extensionContext({ ui: liveUi }));

		assert.equal(uiAgent.messageCount, 2);
		assert.equal(uiAgent.totalTokens, 12);
		assert.ok(liveUi.widgets.length > 0);
	});

	void it("startRefresh drives one interval; teardown and reset stop it", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const ui = recordingUi({ theme: rendererTheme() });
		const agents = [makeRunningSubagent(1)];
		const widget = new SubagentWidgetManager(() => [...agents]);
		widget.attachContext(extensionContext({ ui }));

		const afterAttach = ui.widgets.length;
		widget.startRefresh();
		const afterStart = ui.widgets.length;
		t.mock.timers.tick(80);
		const afterOneTick = ui.widgets.length;

		assert.ok(afterStart > afterAttach, "startRefresh updates immediately");
		assert.equal(afterOneTick - afterStart, 1, "one interval ticks once per 80ms");

		widget.startRefresh();
		const afterSecondStart = ui.widgets.length;
		t.mock.timers.tick(80);
		assert.equal(ui.widgets.length - afterSecondStart, 1, "a second start adds no second interval");

		agents.length = 0;
		t.mock.timers.tick(80);
		const last = ui.widgets.findLast((entry) => entry.key === "subagent-status");
		assert.equal(last?.content, undefined, "drained agents clear the widget");
		const atTeardown = ui.widgets.length;
		t.mock.timers.tick(1_000);
		assert.equal(ui.widgets.length, atTeardown, "no updates after teardown");

		agents.push(makeRunningSubagent(2));
		widget.startRefresh();
		widget.reset();
		const atReset = ui.widgets.length;
		t.mock.timers.tick(1_000);
		assert.equal(ui.widgets.length, atReset, "reset stops the refreshes");
		// The frame restarts from the first spinner phase after a reset.
		const frame = new SubagentWidgetManager(() => [makeRunningSubagent(5)]);
		frame.attachContext(extensionContext({ ui: recordingUi({ theme: rendererTheme() }) }));
		t.mock.timers.tick(80);
		frame.reset();
		assert.match(frame.renderForTest().join("\n"), /◜/, "spinner restarts at the first frame");
	});

	void it("skips unchanged transcripts and re-parses growth", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-resize-"));
		const file = join(dir, "child.jsonl");

		writeFileSync(file, `${growthEntry("first", 11)}\n`);
		const running = sessionAgent(file);
		const widget = new SubagentWidgetManager(() => [running]);
		widget.refreshRunningSubagentStateForTest(running);
		assert.equal(running.messageCount, 1);

		// Same byte size with a known count: the re-parse must be skipped, so a
		// hand-edited count survives untouched.
		running.messageCount = 999;
		widget.refreshRunningSubagentStateForTest(running);
		assert.equal(running.messageCount, 999, "unchanged size skips the re-parse");

		// Growth re-parses and overwrites every derived field.
		writeFileSync(file, `${growthEntry("first", 11)}\n${growthEntry("second", 5)}\n`);
		widget.refreshRunningSubagentStateForTest(running);
		assert.equal(running.messageCount, 2);
		assert.equal(running.totalTokens, 16);
		assert.equal(running.lastAssistantText, "second");
	});

	void it("unreadable or missing transcripts fail soft", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-failsoft-"));

		// A directory where the transcript should be: stat succeeds, the read throws.
		const asDir = join(dir, "dir.jsonl");
		mkdirSync(asDir);
		const unreadable = sessionAgent(asDir, { id: "child-unreadable" });

		// A missing file: the existsSync guard returns before any read.
		const missing = sessionAgent(join(dir, "nope.jsonl"), { id: "child-missing", activity: "preset" });

		const widget = new SubagentWidgetManager(() => [unreadable, missing]);
		widget.refreshRunningSubagentStateForTest(unreadable);
		widget.refreshRunningSubagentStateForTest(missing);

		assert.equal(unreadable.activity, "starting…");
		assert.ok((unreadable.bytes ?? 0) > 0);
		assert.equal(missing.activity, "preset", "a missing file changes nothing");
		assert.equal(missing.bytes, undefined);
	});

	void it("resolves the context label from fallback windows and the registry, and rejects unusable usage", () => {
		const dir = mkdtempSync(join(tmpdir(), "widget-ctxlabel-"));

		const agent = (name: string, fields: Parameters<typeof assistant>[0], opts: Partial<RunningSubagent> = {}) =>
			sessionAgent(writeSession(dir, [{ type: "message", message: assistant(fields) }], name), {
				id: `child-${name}`,
				...opts,
			});

		const prefixed = agent(
			"prefixed",
			{ model: "anthropic/claude-x", usage: { totalTokens: 1000 } },
			{ modelContextWindow: 100_000 },
		);

		const registry = agent("registry", { provider: "openai", model: "gpt-5.1", usage: { totalTokens: 4000 } });
		const miss = agent("miss", { provider: "openai", model: "missing-model", usage: { totalTokens: 10 } });
		// A providerless prefixed id splits before the registry lookup.
		const providerlessPrefixed = agent("pl-prefixed", { model: "openai/gpt-5.1", usage: { totalTokens: 4000 } });
		const zero = agent("zero", { model: "claude-x", usage: { totalTokens: 0 } }, { modelContextWindow: 1000 });
		const anonymous = agent("anon", {});

		// A foreign provider prefix is never stripped or re-split.
		const foreignPrefix = agent("foreign", {
			provider: "anthropic",
			model: "openai/gpt-5.1",
			usage: { totalTokens: 4000 },
		});

		// The launch provider's own prefix is stripped before the lookup.
		const doubled = agent("doubled", { provider: "openai", model: "openai/gpt-5.1", usage: { totalTokens: 4000 } });

		// Parts sums feed the label too; absent parts contribute nothing.
		const allParts = agent(
			"all-parts",
			{ model: "claude-x", usage: { input: 300, output: 200, cacheRead: 100, cacheWrite: 50 } },
			{ modelContextWindow: 1000 },
		);

		const inputOnly = agent("input-only", { model: "claude-x", usage: { input: 500 } }, { modelContextWindow: 1000 });

		const outputOnly = agent(
			"output-only",
			{ model: "claude-x", usage: { output: 200 } },
			{ modelContextWindow: 1000 },
		);

		// No totalTokens: the parts sum feeds the label.
		const parts = agent(
			"parts",
			{ model: "claude-x", usage: { input: 300, output: 200 } },
			{ modelContextWindow: 1000 },
		);

		const widget = new SubagentWidgetManager(() => []);
		widget.attachContext(extensionContext({ ui: recordingUi({ theme: rendererTheme() }) }));

		widget.refreshRunningSubagentStateForTest(prefixed);
		widget.refreshRunningSubagentStateForTest(registry);
		widget.refreshRunningSubagentStateForTest(miss);
		widget.refreshRunningSubagentStateForTest(providerlessPrefixed);
		widget.refreshRunningSubagentStateForTest(zero);
		widget.refreshRunningSubagentStateForTest(anonymous);
		widget.refreshRunningSubagentStateForTest(parts);
		widget.refreshRunningSubagentStateForTest(foreignPrefix);
		widget.refreshRunningSubagentStateForTest(doubled);
		widget.refreshRunningSubagentStateForTest(allParts);
		widget.refreshRunningSubagentStateForTest(inputOnly);
		widget.refreshRunningSubagentStateForTest(outputOnly);

		assert.equal(prefixed.contextLabel, "1K/100K ctx (1.0%)");
		assert.equal(registry.contextLabel, "4K/400K ctx (1.0%)");
		assert.equal(miss.contextLabel, undefined);
		assert.equal(providerlessPrefixed.contextLabel, "4K/400K ctx (1.0%)");
		assert.equal(zero.contextLabel, undefined);
		assert.equal(anonymous.contextLabel, undefined);
		assert.equal(parts.contextLabel, "500/1K ctx (50.0%)");
		assert.equal(foreignPrefix.contextLabel, undefined, "a foreign prefix is not re-split");
		assert.equal(doubled.contextLabel, "4K/400K ctx (1.0%)", "the own prefix is stripped");
		assert.equal(allParts.contextLabel, "650/1K ctx (65.0%)");
		assert.equal(inputOnly.contextLabel, "500/1K ctx (50.0%)");
		assert.equal(outputOnly.contextLabel, "200/1K ctx (20.0%)");
	});

	void it("renders an unreadable verified manifest as an ordinary agent", () => {
		const emptyDir = mkdtempSync(join(tmpdir(), "widget-vf-empty-"));
		const lines = new SubagentWidgetManager(() => [verifiedAgent(emptyDir)]).renderForTest().map(stripAnsi).join("\n");

		assert.doesNotMatch(lines, /attempts ·/, "no group header without a readable manifest");
		assert.match(lines, /└─ ◜ vf-demo \[vf-worker\]/, "the agent renders as ordinary");
	});

	void it("skips the title row when no title text is available", () => {
		const blank = makeRunningSubagent(7);
		blank.title = "";
		blank.task = " ";
		const lines = renderOne(blank).split("\n");

		assert.equal(lines.length, 3, "widget header, agent header and activity only — no empty title row");
		assert.match(lines[1], /\[scout\]$/);
	});

	void it("renders candidate tool-use counts only when present", () => {
		const { runDir } = buildVerifiedRun({
			state: "running",
			candidates: [{ settled: true, toolUse: true }, {}],
		});

		const lines = new SubagentWidgetManager(() => [verifiedAgent(runDir)]).renderForTest().map(stripAnsi).join("\n");

		assert.match(lines, /attempt 1 · done · 1 tool use$/m, "exactly one tool use, singular");
		assert.doesNotMatch(lines, /attempt 2 ·[^\n]*tool use/, "no phantom tool uses");
		assert.doesNotMatch(lines, /· $/m, "no dangling stats separator");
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
