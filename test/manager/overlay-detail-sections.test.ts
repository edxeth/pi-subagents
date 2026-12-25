import { SessionManager } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CompletedSubagentResult, RunningSubagent } from "../../src/types.ts";
import { completedSubagentResults, runningSubagents } from "../../src/child-run/state.ts";
import { buildCompletedItems } from "../../src/manager/completed-items.ts";
import { type AgentDetailDefaults, buildSections } from "../../src/manager/launch-policy-sections.ts";
import { buildRunningItems } from "../../src/manager/running-items.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

let dir: string | undefined;

function writeSession(name: string, lines: unknown[]) {
	dir ??= createTestDir();
	const sessionFile = join(dir, name);

	writeFileSync(sessionFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

	return sessionFile;
}

function cleanup() {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
	resetSubagentState();
}

const baseRunning: RunningSubagent = {
	id: "run-1",
	name: "auth-scout",
	task: "Scout the auth flow",
	mode: "background",
	executionState: "running",
	deliveryState: "detached",
	parentClosePolicy: "terminate",
	startTime: 0,
	sessionFile: "",
};

const baseCompleted: CompletedSubagentResult = {
	id: "done-1",
	name: "auth-scout",
	task: "Scout the auth flow",
	summary: "Found the auth flow",
	mode: "background",
	status: "completed",
	deliveryState: "detached",
	parentClosePolicy: "terminate",
	async: true,
	deliveredTo: null,
	exitCode: 0,
	elapsed: 12,
};

const LAUNCH_TIMESTAMP = "2026-01-02T03:04:05.000Z";

function sessionManagerFor(file: string) {
	const manager = SessionManager.inMemory();
	manager.setSessionFile(file);

	return manager;
}

void describe("buildSections", () => {
	void it("renders every section with defaults when nothing was launched", () => {
		assert.deepEqual(buildSections(null, undefined), [
			{
				title: "Identity",
				fields: [
					{ label: "name", value: "—" },
					{ label: "description", value: "—" },
					{ label: "agent file", value: "—" },
				],
			},
			{
				title: "Runtime",
				fields: [
					{ label: "mode", value: "interactive" },
					{ label: "session-mode", value: "lineage-only" },
					{ label: "async", value: "true" },
					{ label: "auto-exit", value: "false" },
					{ label: "parent-close", value: "terminate" },
					{ label: "no-session", value: "false" },
					{ label: "timeout", value: "none" },
				],
			},
			{
				title: "Model",
				fields: [
					{ label: "model", value: "default" },
					{ label: "thinking", value: "default" },
					{ label: "allow-model-override", value: "false" },
				],
			},
			{
				title: "Workspace",
				fields: [
					{ label: "cwd", value: "parent cwd" },
					{ label: "trust-project", value: "false" },
					{ label: "flags", value: "none" },
					{ label: "env", value: "none" },
				],
			},
			{
				title: "Capabilities",
				fields: [
					{ label: "tools", value: "all" },
					{ label: "deny-tools", value: "none" },
					{ label: "extensions", value: "all" },
					{ label: "skills", value: "all" },
					{ label: "inject-skills", value: "none" },
					{ label: "spawning", value: "false" },
					{ label: "no-context-files", value: "false" },
					{ label: "inherit-append-system", value: "false" },
				],
			},
		]);
	});

	void it("fills rows from the definition when no launch record exists", () => {
		const defs: AgentDetailDefaults = {
			name: "def-scout",
			description: "Definition description",
			path: "/agents/def-scout.md",
			model: "prov/def-model",
			thinking: "high",
			timeout: 90,
			idleTimeout: 30,
			onTimeout: "block-resume",
			mode: "background",
			sessionMode: "fork",
			async: false,
			autoExit: true,
			parentClosePolicy: "continue",
			noSession: true,
			cwd: "/defs/cwd",
			trustProject: true,
			flags: "--flag",
			env: "KEY=value",
			tools: "read,grep",
			denyTools: "bash",
			extensions: "ext-a",
			skills: "skill-a",
			injectSkills: "skill-b",
			spawning: ["x-scout", "y-runner"],
			noContextFiles: true,
			inheritAppendSystem: true,
			allowModelOverride: true,
		};

		const sections = buildSections(defs, undefined);

		assert.deepEqual(sections.find((section) => section.title === "Identity")?.fields, [
			{ label: "name", value: "def-scout" },
			{ label: "description", value: "Definition description" },
			{ label: "agent file", value: "/agents/def-scout.md" },
		]);
		assert.deepEqual(sections.find((section) => section.title === "Runtime")?.fields, [
			{ label: "mode", value: "background" },
			{ label: "session-mode", value: "fork" },
			{ label: "async", value: "false" },
			{ label: "auto-exit", value: "true" },
			{ label: "parent-close", value: "continue" },
			{ label: "no-session", value: "true" },
			{ label: "timeout", value: "90s / idle 30s (block-resume)" },
		]);
		assert.deepEqual(sections.find((section) => section.title === "Model")?.fields, [
			{ label: "model", value: "prov/def-model" },
			{ label: "thinking", value: "high" },
			{ label: "allow-model-override", value: "true" },
		]);
		assert.deepEqual(sections.find((section) => section.title === "Workspace")?.fields, [
			{ label: "cwd", value: "/defs/cwd" },
			{ label: "trust-project", value: "true" },
			{ label: "flags", value: "--flag" },
			{ label: "env", value: "KEY=value" },
		]);
		assert.deepEqual(sections.find((section) => section.title === "Capabilities")?.fields, [
			{ label: "tools", value: "read,grep" },
			{ label: "deny-tools", value: "bash" },
			{ label: "extensions", value: "all" },
			{ label: "skills", value: "skill-a" },
			{ label: "inject-skills", value: "skill-b" },
			{ label: "spawning", value: "x-scout,y-runner" },
			{ label: "no-context-files", value: "true" },
			{ label: "inherit-append-system", value: "true" },
		]);
	});

	void it("lets the managed launch record own its booleans and adds launch rows", () => {
		const defs: AgentDetailDefaults = {
			name: "def-scout",
			model: "prov/def-model",
			async: true,
			noContextFiles: false,
			allowModelOverride: true,
		};

		const meta = {
			version: 1 as const,
			mode: "background" as const,
			timestamp: LAUNCH_TIMESTAMP,
			name: "auth-scout",
			modelRef: "prov/managed-ref",
			definitionModel: "prov/def-meta",
			definitionThinking: "low",
			model: "prov/launch-override",
			thinking: "mid",
			modelSource: "launch-override" as const,
			async: false,
			noContextFiles: true,
			extensions: ["ext-a", "ext-b"],
		};

		const sections = buildSections(defs, meta);

		assert.deepEqual(sections.find((section) => section.title === "Identity")?.fields, [
			{ label: "name", value: "auth-scout" },
			{ label: "description", value: "—" },
			{ label: "agent file", value: "—" },
		]);
		assert.deepEqual(sections.find((section) => section.title === "Runtime")?.fields, [
			{ label: "mode", value: "background" },
			{ label: "session-mode", value: "lineage-only" },
			{ label: "async", value: "false" },
			{ label: "auto-exit", value: "false" },
			{ label: "parent-close", value: "terminate" },
			{ label: "no-session", value: "undefined" },
			{ label: "timeout", value: "none" },
			{ label: "launched", value: new Date(LAUNCH_TIMESTAMP).toLocaleString() },
		]);
		assert.deepEqual(sections.find((section) => section.title === "Model")?.fields, [
			{ label: "model", value: "prov/def-meta" },
			{ label: "thinking", value: "low" },
			{ label: "resolved", value: "prov/managed-ref" },
			{ label: "allow-model-override", value: "false" },
			{ label: "override-model", value: "prov/launch-override" },
			{ label: "override-thinking", value: "mid" },
		]);
		const capabilities = sections.find((section) => section.title === "Capabilities");

		assert.deepEqual(
			capabilities?.fields.find((field) => field.label === "extensions"),
			{ label: "extensions", value: "ext-a, ext-b" },
		);
		assert.deepEqual(
			capabilities?.fields.find((field) => field.label === "no-context-files"),
			{ label: "no-context-files", value: "true" },
		);
	});

	void it("keeps the launch-record overrides out when the model came from parent or agent", () => {
		const meta = {
			version: 1 as const,
			mode: "background" as const,
			modelSource: "agent" as const,
		};

		const sections = buildSections(null, meta);
		const modelLabels = sections.find((section) => section.title === "Model")?.fields.map((field) => field.label);

		assert.deepEqual(modelLabels, ["model", "thinking", "allow-model-override"]);
	});
});

function runtimeSectionOf(running: RunningSubagent) {
	runningSubagents.set(running.id, running);

	try {
		const [item] = buildRunningItems(extensionContext({ cwd: "/tmp" }));

		return item?.detailSections.at(-1);
	} finally {
		cleanup();
	}
}

void describe("the live runtime section of a running item", () => {
	void it("renders the live runtime rows in order", () => {
		const section = runtimeSectionOf({
			...baseRunning,
			startTime: Date.now() - 65_000,
			messageCount: 4,
			toolUses: 2,
			contextTokens: 1500,
			modelContextWindow: 200_000,
			activity: "reading files",
			sessionFile: "/tmp/child.jsonl",
			surface: "pane-1",
			childProcess: spawn("true"),
		});

		assert.equal(section?.title, "Runtime");
		assert.deepEqual(
			section?.fields.map((field) => field.label),
			["elapsed", "messages", "tool uses", "context", "activity", "session", "pane", "PID"],
		);
		assert.deepEqual(
			section?.fields.find((field) => field.label === "context"),
			{ label: "context", value: "1.5K/200K" },
		);
	});

	void it("keeps the token ratio even when the child publishes a context label", () => {
		const section = runtimeSectionOf({
			...baseRunning,
			contextTokens: 1500,
			modelContextWindow: 200_000,
			contextLabel: "warming up",
		});

		assert.deepEqual(section?.fields, [{ label: "context", value: "1.5K/200K" }]);
	});

	void it("shows the child's context label when no window gives a ratio", () => {
		const section = runtimeSectionOf({ ...baseRunning, contextLabel: "warming up" });

		assert.deepEqual(section?.fields, [{ label: "context", value: "warming up" }]);
	});

	void it("falls back to a bare token count without a window or label", () => {
		const section = runtimeSectionOf({ ...baseRunning, contextTokens: 1500 });

		assert.deepEqual(section?.fields, [{ label: "tokens", value: "1.5K" }]);
	});

	void it("omits every row for a bare running subagent", () => {
		assert.deepEqual(runtimeSectionOf(baseRunning), { title: "Runtime", fields: [] });
	});
});

void describe("buildRunningItems", () => {
	void it("builds one killable item per running subagent with usage stats", () => {
		try {
			runningSubagents.set(baseRunning.id, {
				...baseRunning,
				startTime: Date.now() - 1000,
				toolUses: 1,
				contextTokens: 1500,
				modelContextWindow: 200_000,
				sessionFile: "/tmp/child.jsonl",
			});

			const [item] = buildRunningItems(extensionContext({ cwd: "/tmp" }));

			assert.equal(item?.id, "run-1");
			assert.equal(item?.name, "auth-scout");
			assert.equal(item?.action.kind, "kill");
			assert.match(item?.stats.join(" ") ?? "", /1 tool/);
			assert.match(item?.stats.join(" ") ?? "", /1\.5K\/200K ctx/);
			assert.deepEqual(
				item?.detailSections.map((section) => section.title),
				["Identity", "Runtime", "Model", "Workspace", "Capabilities", "Runtime"],
			);
		} finally {
			cleanup();
		}
	});
});

void describe("running item step time", () => {
	void it("gives a running item the time of the step its transcript names, in the widget's style", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });

		try {
			runningSubagents.set("step-1", {
				...baseRunning,
				id: "step-1",
				startTime: Date.now() - 600_000,
				activity: "codemode…",
				activityStartedAt: Date.now() - 125_000,
			});

			runningSubagents.set("step-2", {
				...baseRunning,
				id: "step-2",
				startTime: Date.now() - 4_000,
				taskPreview: "Auth flow map",
			});

			const [stepping, starting] = buildRunningItems(extensionContext({ cwd: "/tmp" }));

			assert.equal(stepping?.activity, "codemode…");
			assert.equal(stepping?.activityElapsed, "2m 5s");
			assert.equal(stepping?.stats.at(-1), "10m 0s");
			assert.equal(starting?.activity, "Auth flow map");
			assert.equal(starting?.activityElapsed, undefined, "the title stands in for a step, so it gets no time");
		} finally {
			cleanup();
		}
	});
});

void describe("buildCompletedItems", () => {
	void it("builds resumable items from in-memory results and the parent session log", async () => {
		try {
			const childFile = writeSession("done-child.jsonl", [
				{ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
			]);

			const recoveredFile = writeSession("recovered-child.jsonl", [
				{ type: "session", version: 3, id: "r", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" },
			]);

			const parentFile = writeSession("parent.jsonl", [
				{ type: "session", version: 3, id: "p", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" },
				{
					type: "custom_message",
					customType: "subagent_result",
					details: {
						id: "recovered-1",
						name: "log-runner",
						agent: "runner",
						status: "failed",
						exitCode: 2,
						elapsed: 5,
						sessionFile: recoveredFile,
						errorMessage: "killed",
					},
				},
			]);

			completedSubagentResults.set("done-1", { ...baseCompleted, sessionFile: childFile });

			const ctx = extensionContext({ cwd: "/tmp", sessionManager: sessionManagerFor(parentFile) });

			const items = buildCompletedItems(ctx);

			assert.deepEqual(
				items.map((item) => [item.name, item.action.kind, item.status]),
				[
					["auth-scout", "resume", undefined],
					["log-runner", "resume", "failed"],
				],
			);
			assert.equal(items[0]?.stats[0], "12s");
			assert.match(items[0]?.activity ?? "", /Found the auth flow/);
			assert.equal(items[1]?.activity, "error: killed");
		} finally {
			cleanup();
		}
	});

	void it("skips recovered runs whose session a listed item already shows or that are still running", async () => {
		try {
			const childFile = writeSession("shared-child.jsonl", []);
			const runningSessionFile = writeSession("running-child.jsonl", []);

			const parentFile = writeSession("parent-2.jsonl", [
				{ type: "session", version: 3, id: "p2", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" },
				{
					type: "custom_message",
					customType: "subagent_result",
					details: { id: "dup-1", name: "dup", sessionFile: childFile, status: "completed", exitCode: 0 },
				},
				{
					type: "custom_message",
					customType: "subagent_result",
					details: {
						id: "live-1",
						name: "live",
						sessionFile: runningSessionFile,
						status: "completed",
						exitCode: 0,
					},
				},
			]);

			completedSubagentResults.set("done-1", { ...baseCompleted, sessionFile: childFile });
			runningSubagents.set("live-run", {
				...baseRunning,
				id: "live-run",
				name: "live",
				sessionFile: runningSessionFile,
			});

			const ctx = extensionContext({ cwd: "/tmp", sessionManager: sessionManagerFor(parentFile) });

			const items = buildCompletedItems(ctx);

			assert.deepEqual(
				items.map((item) => item.name),
				["auth-scout"],
			);
		} finally {
			cleanup();
		}
	});
});

void describe("runningUsageStats fallbacks", () => {
	void it("falls back across context label and raw tokens, and pluralizes tool counts", () => {
		try {
			runningSubagents.set("stats-1", {
				...baseRunning,
				id: "stats-1",
				toolUses: 2,
				contextTokens: 1500,
				modelContextWindow: 200_000,
			});
			const [withRatio] = buildRunningItems(extensionContext({ cwd: "/tmp" }));
			assert.match(withRatio?.stats.join(" ") ?? "", /2 tools/);
			assert.match(withRatio?.stats.join(" ") ?? "", /1\.5K\/200K ctx/);

			runningSubagents.set("stats-1", { ...baseRunning, id: "stats-1", contextLabel: "72% of 200K" });
			const [withLabel] = buildRunningItems(extensionContext({ cwd: "/tmp" }));
			assert.match(withLabel?.stats.join(" ") ?? "", /72% of 200K/);

			runningSubagents.set("stats-1", { ...baseRunning, id: "stats-1", contextTokens: 900 });
			const [rawTokens] = buildRunningItems(extensionContext({ cwd: "/tmp" }));
			assert.match(rawTokens?.stats.join(" ") ?? "", /900 tokens/);

			runningSubagents.set("stats-1", { ...baseRunning, id: "stats-1" });
			const [bare] = buildRunningItems(extensionContext({ cwd: "/tmp" }));
			assert.equal(
				bare?.stats.some((stat) => stat.includes("tool")),
				false,
			);
		} finally {
			runningSubagents.delete("stats-1");
			cleanup();
		}
	});
});
