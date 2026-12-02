// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

function stripAnsi(text: string) {
	return text.replace(ANSI_SGR, "");
}

interface BuiltVerifiedRun {
	runDir: string;
}

interface CandidateSessionMessage {
	role: string;
	provider: string;
	model: string;
	usage?: { totalTokens: number };
	content: Array<{ type: string; text: string }>;
}

function writeCandidateSession(file: string, usage?: { totalTokens: number }, toolUse = false) {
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
		rawExitCode?: number | null;
		usage?: { totalTokens: number };
		toolUse?: boolean;
	}>;
}) {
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

	const builtVerifiedRun: BuiltVerifiedRun = { runDir };

	return builtVerifiedRun;
}

function at(msAgo: number) {
	return new Date(Date.now() - msAgo).toISOString();
}

function verifiedAgent(runDir: string) {
	const runningSubagent: RunningSubagent = {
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

	return runningSubagent;
}

function makeRunningSubagent(index: number) {
	const runningSubagent: RunningSubagent = {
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

	return runningSubagent;
}

void describe("widget manager direct module tests", () => {
	void it("renders nothing when no subagents are running", () => {
		const widget = new SubagentWidgetManager(() => []);
		assert.deepEqual(widget.renderForTest(), []);
	});

	void it("renders the updated agent summary layout", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });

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
			startTime: Date.now() - 65_000,
			sessionFile: "/tmp/child-1.jsonl",
			messageCount: 3,
			toolUses: 1,
			pendingToolCount: 1,
			activity: "reading auth module",
			modelRef: "zai-messages/glm-5.1:high",
		};

		const widget = new SubagentWidgetManager(() => [running]);
		const lines = widget.renderForTest(120).join("\n");

		assert.match(lines, /^● Agents · 1 running · 1m 5s$/m);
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
		assert.doesNotMatch(lines, /verifier/);
		assert.match(attempt1 ?? "", /├─ attempt 1/);
		assert.match(attempt2 ?? "", /└─ attempt 2/);
	});

	void it("shows how long a running attempt has been on its step, and no time for a settled one", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
		const { runDir } = buildVerifiedRun({ state: "running", candidates: [{ settled: true }, {}] });

		writeFileSync(
			join(runDir, "w2.jsonl"),
			`${JSON.stringify({
				type: "message",
				timestamp: new Date(Date.now() - 42_000).toISOString(),
				message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash" }] },
			})}\n`,
		);

		const lines = new SubagentWidgetManager(() => [verifiedAgent(runDir)]).renderForTest().map(stripAnsi).join("\n");

		assert.match(lines, /^ +├─ attempt 1 · done$/m);
		assert.match(lines, /^ +└─ attempt 2 · running command… · 42s$/m);
	});

	void it("keeps a running attempt's time whole on a narrow terminal, leaving out the facts that do not fit", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
		const { runDir } = buildVerifiedRun({ state: "running", candidates: [{}] });

		const entries = [
			{
				type: "message",
				timestamp: at(150_000),
				message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash" }] },
			},
			{ type: "message", timestamp: at(130_000), message: { role: "toolResult", toolCallId: "c1", content: [] } },
			{
				type: "message",
				timestamp: at(125_000),
				message: { role: "assistant", content: [{ type: "text", text: "word ".repeat(30) }] },
			},
		];

		writeFileSync(join(runDir, "w1.jsonl"), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

		const row = (width: number) =>
			new SubagentWidgetManager(() => [verifiedAgent(runDir)])
				.renderForTest(width)
				.map(stripAnsi)
				.find((line) => line.includes("attempt 1")) ?? "";

		assert.match(row(80), /attempt 1 · word word .*… · 2m 5s · 1 tool use$/);
		assert.ok(row(80).length <= 76, row(80));
		assert.match(row(40), /attempt 1 · wor.*… · 2m 5s$/, "the facts go when they leave the text no cell");
		assert.ok(row(40).length <= 36, row(40));
		assert.match(row(200), /attempt 1 · (word ){16}… · 2m 5s · 1 tool use$/, "only the reply preview's own cut");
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

function writeSession(dir: string, entries: unknown[], name = "child") {
	const sessionFile = join(dir, `${name}.jsonl`);
	writeFileSync(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

	return sessionFile;
}

function sessionAgent(sessionFile: string, overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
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

	return runningSubagent;
}

void describe("widget session-derived stats", () => {
	void it("resolves the model context window through the registry", () => {
		const widget = new SubagentWidgetManager(() => []);

		assert.equal(widget.resolveModelContextWindow("openai/gpt-5.1"), undefined);
		assert.equal(widget.resolveModelContextWindow(undefined), undefined);

		widget.attachContext(extensionContext({ ui: recordingUi({ theme: rendererTheme() }) }));
		assert.equal(widget.resolveModelContextWindow(undefined), undefined, "no ref even with a registry");
		assert.equal(widget.resolveModelContextWindow("openai/gpt-5.1"), 400_000);
		assert.equal(widget.resolveModelContextWindow("openai/gpt-5.1:high"), 400_000);
		assert.equal(widget.resolveModelContextWindow("openai/missing-model"), undefined);
		assert.equal(widget.resolveModelContextWindow("gpt-5.1"), undefined);
	});

	void it("renders a verified run through a bound UI context", () => {
		const { runDir } = buildVerifiedRun({ state: "running", candidates: [{}, {}] });
		const agents = [verifiedAgent(runDir)];
		const ui = recordingUi({ theme: rendererTheme() });
		const widget = new SubagentWidgetManager(() => [...agents]);
		widget.attachContext(extensionContext({ ui }));

		const rendered = ui.widgets.findLast((entry) => entry.key === "subagent-status");
		assert.ok(Array.isArray(rendered?.content));
		assert.match(rendered.content.map(stripAnsi).join("\n"), /2 attempts · running/);
	});
});

function growthEntry(text: string, totalTokens: number) {
	return JSON.stringify({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text }], usage: { totalTokens } },
	});
}

function renderOne(agent: RunningSubagent) {
	return new SubagentWidgetManager(() => [agent]).renderForTest().map(stripAnsi).join("\n");
}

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

		running.messageCount = 999;
		widget.refreshRunningSubagentStateForTest(running);
		assert.equal(running.messageCount, 999, "unchanged size skips the re-parse");

		writeFileSync(file, `${growthEntry("first", 11)}\n${growthEntry("second", 5)}\n`);
		widget.refreshRunningSubagentStateForTest(running);
		assert.equal(running.messageCount, 2);
		assert.equal(running.totalTokens, 16);
		assert.equal(running.lastAssistantText, "second");
	});

	void it("unreadable or missing transcripts fail soft", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
		const dir = mkdtempSync(join(tmpdir(), "widget-failsoft-"));

		const asDir = join(dir, "dir.jsonl");
		mkdirSync(asDir);
		const unreadable = sessionAgent(asDir, { id: "child-unreadable", startTime: Date.now() - 7_000 });

		const missing = sessionAgent(join(dir, "nope.jsonl"), { id: "child-missing", activity: "preset" });

		const widget = new SubagentWidgetManager(() => [unreadable, missing]);
		widget.refreshRunningSubagentStateForTest(unreadable);
		widget.refreshRunningSubagentStateForTest(missing);

		assert.equal(unreadable.activity, "starting…");
		assert.equal(renderOne(unreadable).split("\n").at(-1), "     starting… · 7s", "starting since launch");
		assert.equal(missing.activity, "preset", "a missing file changes nothing");
		assert.equal(missing.activityStartedAt, undefined);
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
		const providerlessPrefixed = agent("pl-prefixed", { model: "openai/gpt-5.1", usage: { totalTokens: 4000 } });
		const zero = agent("zero", { model: "claude-x", usage: { totalTokens: 0 } }, { modelContextWindow: 1000 });
		const anonymous = agent("anon", {});

		const foreignPrefix = agent("foreign", {
			provider: "anthropic",
			model: "openai/gpt-5.1",
			usage: { totalTokens: 4000 },
		});

		const doubled = agent("doubled", { provider: "openai", model: "openai/gpt-5.1", usage: { totalTokens: 4000 } });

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
