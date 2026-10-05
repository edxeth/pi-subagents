import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SubagentWidgetManager } from "../../src/runtime/widget.ts";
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
function writeCandidateSession(file: string, usage?: { totalTokens: number }): void {
	const message: CandidateSessionMessage = {
		role: "assistant",
		provider: "openai-cpa",
		model: "openai-cpa/gpt-5.6-luna",
		content: [{ type: "text", text: "working on the fix" }],
	};

	if (usage) message.usage = usage;

	const entries = [{ type: "message", message }];

	writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

function buildVerifiedRun(options: {
	state: VerifiedRunManifest["state"];
	candidates: Array<{ settled?: boolean; exitCode?: number | null; usage?: { totalTokens: number } }>;
}): BuiltVerifiedRun {
	const parent = mkdtempSync(join(tmpdir(), "widget-vf-"));
	const runId = `vf-test-${Math.random().toString(16).slice(2, 8)}`;
	const runDir = join(parent, runId);
	mkdirSync(runDir, { recursive: true });

	const sessions = options.candidates.map((candidate, index) => {
		const file = join(runDir, `w${index + 1}.jsonl`);
		writeCandidateSession(file, candidate.usage);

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
			exitCode: candidate.settled ? (candidate.exitCode ?? 0) : null,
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

		assert.match(lines, /vf-demo \[vf-worker\] · 2 attempts · running/);
		assert.match(lines, /attempt 1 · done/);
		assert.match(lines, /attempt 2 ·/);
		assert.match(lines, /7\.4K\/372K ctx/);
		assert.match(lines, /working on the fix/);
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
