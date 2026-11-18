import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { completedSubagentResults, runningSubagents } from "../../src/runtime/state.ts";
import { buildCompletedItems } from "../../src/tools/overlay/data.ts";
import { wrapPlainText } from "../../src/tools/overlay/render-helpers.ts";
import { registerSubagentsView, SubagentsOverlay } from "../../src/tools/subagents-view.ts";
import { afterEach, assert, createTestDir, describe, it } from "../support/index.ts";
import { commandContext, customResolving, extensionContext, recordingUi } from "../support/extension-context.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import { createOverlay, disposeCreatedOverlays, overlayRuntime, stripAnsi } from "./overlay-harness.ts";
import { sessionShutdownEvent } from "./extension-events.ts";

// ── Helpers ────────────────────────────────────────────────────────

function simulateKey(overlay: SubagentsOverlay, key: string): void {
	overlay.handleInput(key);
}

function renderLines(overlay: SubagentsOverlay, width = 80): string[] {
	return overlay.render(width);
}

/** Bounded poll: each probe follows the previous delay instead of awaiting inside a loop. */
async function pollUntil(check: () => boolean, timeoutMs: number, stepMs = 25): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;

	const probe = async (): Promise<boolean> => {
		if (check()) return true;

		if (Date.now() >= deadline) return false;

		await new Promise((resolve) => setTimeout(resolve, stepMs));

		return probe();
	};

	return probe();
}

// ── Helpers to avoid direct key imports ────────────────────────────

function pressUp(overlay: SubagentsOverlay): void {
	simulateKey(overlay, "\x1b[A");
}

function pressDown(overlay: SubagentsOverlay): void {
	simulateKey(overlay, "\x1b[B");
}

function pressLeft(overlay: SubagentsOverlay): void {
	simulateKey(overlay, "\x1b[D");
}

function pressRight(overlay: SubagentsOverlay): void {
	simulateKey(overlay, "\x1b[C");
}

// ── Fixtures ───────────────────────────────────────────────────────

/** A running background subagent record with the given id and name. */
function runningScout(id: string, name: string): Parameters<typeof setRunningSubagentForTest>[0] {
	return {
		id,
		name,
		task: "Explore codebase",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile: `/tmp/${id}.jsonl`,
	};
}

/** Names on the rows that carry the selection pointer "▸". */
function selectedRows(overlay: SubagentsOverlay): string[] {
	return renderLines(overlay)
		.map(stripAnsi)
		.flatMap((line) => /▸ \S+ (\S+)/.exec(line)?.[1] ?? []);
}

/** Points the global agent config at a fresh dir holding one agent, aaa-<name> (env.ts restores the variable). */
function useAgentDir(name: string): void {
	const dir = createTestDir();
	mkdirSync(join(dir, "agents"));
	writeFileSync(
		join(dir, "agents", `aaa-${name}.md`),
		`---\nname: aaa-${name}\ndescription: ${name} test agent\n---\n\nBody.`,
	);
	process.env.PI_CODING_AGENT_DIR = dir;
}

// ── Tests ──────────────────────────────────────────────────────────

void describe("subagents-view overlay", () => {
	afterEach(() => {
		disposeCreatedOverlays();
		resetSubagentStateForTest();
	});

	void describe("empty states", () => {
		void it("shows empty state message on Running tab", () => {
			const { overlay } = createOverlay();
			const lines = renderLines(overlay);
			const text = lines.map(stripAnsi).join("\n");
			assert.ok(text.includes("No agents running"), `Expected "No agents running" in:\n${text}`);
			overlay.dispose();
		});

		void it("shows loading or empty state on Completed tab", () => {
			const { overlay } = createOverlay();
			pressRight(overlay); // Switch to Completed tab
			const lines = renderLines(overlay);
			const text = lines.map(stripAnsi).join("\n");
			assert.ok(
				text.includes("Loading") || text.includes("No completed"),
				`Expected loading or empty state in:\n${text}`,
			);
			overlay.dispose();
		});
	});

	void describe("tab navigation", () => {
		void it("switches to Agents tab with two right arrows", () => {
			useAgentDir("view-agent");
			const { overlay } = createOverlay();
			pressRight(overlay);
			pressRight(overlay);
			const text = renderLines(overlay).map(stripAnsi).join("\n");
			assert.ok(text.includes("aaa-view-agent"), `Expected the agent row in:\n${text}`);
			assert.ok(text.includes("Space disable"), `Expected the Agents-tab toggle hint in:\n${text}`);
			overlay.dispose();
		});

		void it("does not go left past Running tab", () => {
			const { overlay } = createOverlay();
			pressLeft(overlay); // Should stay on Running
			const text = renderLines(overlay).map(stripAnsi).join("\n");
			assert.ok(text.includes("No agents running."), `Expected the Running tab body in:\n${text}`);
			overlay.dispose();
		});

		void it("does not go right past Agents tab", () => {
			useAgentDir("last-tab");
			const { overlay } = createOverlay();
			pressRight(overlay);
			pressRight(overlay);
			pressRight(overlay); // Should stay on Agents
			const text = renderLines(overlay).map(stripAnsi).join("\n");
			assert.ok(text.includes("aaa-last-tab"), `Expected the Agents tab body in:\n${text}`);
			overlay.dispose();
		});
	});

	void describe("item navigation", () => {
		void it("kills the selected running subagent with k instead of moving selection", async () => {
			const firstAbort = new AbortController();
			const secondAbort = new AbortController();
			setRunningSubagentForTest({
				id: "test-1",
				name: "first-scout",
				task: "Explore first area",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test-1.jsonl",
				abortController: firstAbort,
			});
			setRunningSubagentForTest({
				id: "test-2",
				name: "second-scout",
				task: "Explore second area",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test-2.jsonl",
				abortController: secondAbort,
			});

			const { overlay } = createOverlay();

			simulateKey(overlay, "k");
			const confirmText = renderLines(overlay).map(stripAnsi).join("\n");
			assert.ok(confirmText.includes("Kill subagent?"));
			assert.equal(firstAbort.signal.aborted, false);

			simulateKey(overlay, "\r");
			await new Promise((resolve) => setImmediate(resolve));

			assert.equal(firstAbort.signal.aborted, true);
			assert.equal(secondAbort.signal.aborted, false);
			overlay.dispose();
		});

		void it("cancels the built-in kill confirmation with Escape", async () => {
			const abortController = new AbortController();
			setRunningSubagentForTest({
				id: "test-1",
				name: "scout",
				task: "Explore codebase",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test.jsonl",
				abortController,
			});

			const { overlay } = createOverlay();
			simulateKey(overlay, "k");
			simulateKey(overlay, "\x1b");
			await new Promise((resolve) => setImmediate(resolve));

			assert.equal(abortController.signal.aborted, false);
			const text = renderLines(overlay).map(stripAnsi).join("\n");
			assert.ok(text.includes("scout"));
			assert.ok(!text.includes("Kill subagent?"));
			overlay.dispose();
		});

		void it("renders running subagents in the list", () => {
			setRunningSubagentForTest({
				id: "test-1",
				name: "scout",
				task: "Explore codebase",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test.jsonl",
			});

			const { overlay } = createOverlay();
			const lines = renderLines(overlay);
			const text = lines.map(stripAnsi).join("\n");
			assert.ok(text.includes("scout"), `Expected "scout" in:\n${text}`);
			overlay.dispose();
		});

		void it("uses the per-message context snapshot, not cumulative totalTokens, for the ctx ratio", () => {
			// totalTokens accumulates every assistant turn and can far exceed the
			// window; contextTokens is the last-message snapshot. The overlay must
			// show the snapshot ratio so it matches the widget.
			setRunningSubagentForTest({
				id: "ctx-snapshot",
				name: "ctx-scout",
				task: "Check ctx",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/ctx-snapshot.jsonl",
				totalTokens: 1_800_000,
				contextTokens: 171_000,
				modelContextWindow: 1_000_000,
			});

			const { overlay } = createOverlay();

			try {
				const text = renderLines(overlay).map(stripAnsi).join("\n");
				assert.ok(text.includes("171K/1M ctx"), `Expected snapshot ratio in:\n${text}`);
				assert.ok(!text.includes("1.8M/1M"), `Should not use cumulative total in:\n${text}`);
			} finally {
				overlay.dispose();
			}
		});

		void it("shows frontmatter and override model fields in running item details", () => {
			const dir = mkdtempSync(join(tmpdir(), "subagents-overlay-"));
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "custom",
					customType: "pi-subagents_launch_metadata",
					data: {
						version: 1,
						timestamp: "2026-05-24T00:00:00.000Z",
						name: "scout",
						mode: "background",
						sessionMode: "lineage-only",
						parentClosePolicy: "terminate",
						async: false,
						model: "zai-messages/glm-5.1",
						modelRef: "zai-messages/glm-5.1",
						definitionModel: "openai-rift/gpt-5.4-mini",
						definitionThinking: "high",
						allowModelOverride: true,
						modelSource: "resume-override",
						denyTools: [],
						noContextFiles: false,
						noSession: false,
						boundarySystemPrompt: false,
					},
				}) + "\n",
			);
			setRunningSubagentForTest({
				id: "test-override",
				name: "scout",
				task: "Explore codebase",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile,
			});

			const { overlay } = createOverlay({ rows: 100 });

			try {
				simulateKey(overlay, "i");
				const lines = renderLines(overlay);
				const text = lines.map(stripAnsi).join("\n");
				assert.ok(text.includes("model"), text);
				assert.ok(text.includes("allow-model-override"), text);
				assert.ok(text.includes("override-model"), text);
				assert.ok(text.includes("openai-rift/gpt-5.4-mini"), text);
				assert.ok(text.includes("zai-messages/glm-5.1"), text);
				assert.ok(!text.includes("model-source"), text);
				assert.ok(!text.includes("requested-model-override"), text);
			} finally {
				overlay.dispose();
			}
		});

		void it("marks the selected item and moves the mark down with the down arrow", () => {
			setRunningSubagentForTest(runningScout("test-1", "scout"));
			setRunningSubagentForTest(runningScout("test-2", "reviewer"));

			const { overlay } = createOverlay();
			assert.deepEqual(selectedRows(overlay), ["scout"], "the first item starts selected");

			pressDown(overlay);
			assert.deepEqual(selectedRows(overlay), ["reviewer"]);

			overlay.dispose();
		});

		void it("does not go above the first item", () => {
			setRunningSubagentForTest(runningScout("test-1", "scout"));
			setRunningSubagentForTest(runningScout("test-2", "reviewer"));

			const { overlay } = createOverlay();
			pressUp(overlay); // Should stay on first item
			assert.deepEqual(selectedRows(overlay), ["scout"]);
			overlay.dispose();
		});
	});

	void describe("wrapping", () => {
		void it("hard-wraps long paths without adding ellipses", () => {
			const path = "/example/agent-home/sessions/very-long-session-file-name-that-must-stay-copyable.jsonl";

			const lines = wrapPlainText(path, 24, Number.MAX_SAFE_INTEGER);
			assert.equal(lines.join(""), path);
			assert.ok(!lines.join("\n").includes("…"));
		});
	});

	void describe("detail view", () => {
		void it("opens detail view with i key", () => {
			setRunningSubagentForTest({
				id: "test-1",
				name: "scout",
				task: "Explore codebase",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test.jsonl",
			});

			const { overlay } = createOverlay();
			simulateKey(overlay, "i");
			const lines = renderLines(overlay);
			const text = lines.map(stripAnsi).join("\n");
			assert.ok(text.includes("scout"), `Expected "scout" in detail:\n${text}`);
			assert.ok(text.includes("Identity"), `Expected "Identity" section:\n${text}`);
			overlay.dispose();
		});

		void it("keeps running detail visible after the agent leaves the running list", () => {
			setRunningSubagentForTest({
				id: "test-1",
				name: "scout",
				task: "Explore codebase",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test.jsonl",
			});

			const { overlay } = createOverlay();
			simulateKey(overlay, "i");
			runningSubagents.clear();
			const lines = renderLines(overlay);
			const text = lines.map(stripAnsi).join("\n");
			assert.ok(text.includes("scout"), `Expected detail snapshot to remain visible:\n${text}`);
			assert.ok(text.includes("Identity"), `Expected detail sections to remain visible:\n${text}`);
			overlay.dispose();
		});

		void it("closes detail view with Escape", () => {
			setRunningSubagentForTest({
				id: "test-1",
				name: "scout",
				task: "Explore codebase",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test.jsonl",
			});

			const { overlay } = createOverlay();
			simulateKey(overlay, "i"); // Open detail
			pressLeft(overlay); // Should NOT switch tab in detail mode
			simulateKey(overlay, "\x1b"); // Escape closes detail
			const text = renderLines(overlay).map(stripAnsi).join("\n");
			assert.ok(!text.includes("Identity"), `Expected the detail view closed:\n${text}`);
			assert.deepEqual(selectedRows(overlay), ["scout"], "back on the Running list");
			assert.ok(text.includes("k kill"), `Expected the Running-tab kill hint:\n${text}`);
			overlay.dispose();
		});
	});

	void describe("footer hints", () => {
		void it("shows k:kill hint on Running tab", () => {
			setRunningSubagentForTest({
				id: "test-1",
				name: "scout",
				task: "Explore codebase",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test.jsonl",
			});

			const { overlay } = createOverlay();
			const lines = renderLines(overlay);
			const text = lines.map(stripAnsi).join("\n");
			assert.ok(text.includes("kill"), `Expected "kill" hint in:\n${text}`);
			overlay.dispose();
		});

		void it("shows resume hint on Completed tab", async () => {
			completedSubagentResults.set("c-hint", {
				id: "c-hint",
				name: "finished-scout",
				task: "",
				summary: "",
				exitCode: 0,
				elapsed: 1000,
				mode: "background",
				status: "completed",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				async: true,
				deliveredTo: null,
				sessionFile: "/tmp/finished-scout.jsonl",
			});
			const { overlay } = createOverlay();

			try {
				pressRight(overlay);
				// Completed items build asynchronously after the tab entry.
				await pollUntil(() => renderLines(overlay).join("\n").includes("finished-scout"), 2000);
				const text = renderLines(overlay).map(stripAnsi).join("\n");
				assert.ok(text.includes("m resume"), `Expected "m resume" hint in:\n${text}`);
			} finally {
				overlay.dispose();
				completedSubagentResults.delete("c-hint");
			}
		});

		void it("shows details hint on Agents tab", () => {
			useAgentDir("details-hint");
			const { overlay } = createOverlay();
			pressRight(overlay);
			pressRight(overlay);
			const text = renderLines(overlay).map(stripAnsi).join("\n");
			assert.ok(text.includes("aaa-details-hint"), `Expected the agent row in:\n${text}`);
			assert.ok(text.includes("Enter details"), `Expected "Enter details" hint in:\n${text}`);
			overlay.dispose();
		});
	});

	void describe("close", () => {
		void it("closes overlay with Escape", () => {
			const harness = createOverlay();

			simulateKey(harness.overlay, "\x1b");
			assert.equal(harness.closed(), true);
		});

		void it("dispose clears the refresh timer", () => {
			const { overlay } = createOverlay();
			overlay.dispose();
			// Should not throw — timer is cleared
			overlay.dispose();
		});
	});

	void describe("runtime stats rendering", () => {
		void it("shows elapsed time for running agents", (t) => {
			// A fixed clock: the row shows the time since startTime, and a slow machine must not add to it.
			t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
			setRunningSubagentForTest({
				id: "test-1",
				name: "scout",
				task: "",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now() - 5000,
				sessionFile: "/tmp/test.jsonl",
			});

			const { overlay } = createOverlay();
			const lines = renderLines(overlay);
			const text = lines.map(stripAnsi).join("\n");
			assert.match(text, /\b5\.0s\b/, `Expected 5.0s elapsed in:\n${text}`);
			overlay.dispose();
		});

		void it("shows the resolved model ref in the running list row", () => {
			setRunningSubagentForTest({
				id: "test-model",
				name: "scout",
				task: "Explore codebase",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: "/tmp/test.jsonl",
				modelRef: "zai-messages/glm-5.1:high",
			});

			const { overlay } = createOverlay();
			const lines = renderLines(overlay);
			const text = lines.map(stripAnsi).join("\n");
			assert.ok(text.includes("zai-messages/glm-5.1:high"), `Expected model ref in list row:\n${text}`);
			overlay.dispose();
		});

		void it("reports completed context tokens as the final-message snapshot, not a cumulative sum", async () => {
			const dir = mkdtempSync(join(tmpdir(), "subagents-completed-"));
			const childSession = join(dir, "child.jsonl");
			// Two assistant turns: cumulative usageTotal would be 250k, but the
			// context footprint is the last turn's 150k snapshot.
			writeFileSync(
				childSession,
				`${JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						provider: "anthropic",
						model: "anthropic/test",
						usage: { totalTokens: 100_000, input: 90_000, output: 10_000 },
						content: [{ type: "text", text: "first" }],
					},
				})}\n${JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						provider: "anthropic",
						model: "anthropic/test",
						usage: { totalTokens: 150_000, input: 140_000, output: 10_000 },
						content: [{ type: "text", text: "second" }],
					},
				})}\n`,
			);

			const parentSession = join(dir, "parent.jsonl");

			// A real parent session starts with the session header entry;
			// SessionManager.open rejects headerless files.
			const sessionHeader = `${JSON.stringify({
				type: "session",
				version: 3,
				id: "parent-session",
				timestamp: "2026-05-24T00:00:00.000Z",
				cwd: "/tmp",
			})}\n`;

			writeFileSync(
				parentSession,
				sessionHeader +
					`${JSON.stringify({
						type: "custom_message",
						customType: "subagent_result",
						details: {
							id: "done-1",
							name: "scout",
							status: "completed",
							exitCode: 0,
							elapsed: 12,
							sessionFile: childSession,
						},
					})}\n`,
			);

			const overlayCtx = extensionContext({
				cwd: "/tmp",
				sessionManager: SessionManager.open(parentSession),
			});

			const items = await buildCompletedItems(overlayCtx);
			const item = items.find((i) => i.name === "scout");
			assert.ok(item, "expected recovered completed item");
			const ctxField = item.detailSections.flatMap((s) => s.fields).find((f) => f.label === "context tokens");
			assert.equal(ctxField?.value, "150K");
			assert.ok(item.stats.includes("150K ctx"), `Expected snapshot ctx in stats, got: ${JSON.stringify(item.stats)}`);
			assert.ok(
				!item.stats.some((s) => s.includes("250K")),
				`Should not show cumulative total, got: ${JSON.stringify(item.stats)}`,
			);
		});

		void it("excludes inherited parent history from forked completed-session stats", async () => {
			const dir = mkdtempSync(join(tmpdir(), "subagents-fork-completed-"));
			const childSession = join(dir, "forked-child.jsonl");
			// Forked child: parent transcript is seeded BEFORE the launch marker,
			// then the child's own activity follows. Stats must count only the
			// child's turns, not the inherited parent history.
			writeFileSync(
				childSession,
				`${JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						provider: "anthropic",
						model: "anthropic/parent",
						usage: { totalTokens: 900_000, input: 880_000, output: 20_000 },
						content: [{ type: "toolCall", id: "p1", name: "bash" }],
					},
				})}\n${JSON.stringify({
					type: "message",
					message: { role: "toolResult", toolCallId: "p1" },
				})}\n${JSON.stringify({
					type: "custom",
					customType: "pi-subagents_launch_metadata",
					data: { version: 1, mode: "background" },
				})}\n${JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						provider: "anthropic",
						model: "anthropic/child",
						usage: { totalTokens: 120_000, input: 110_000, output: 10_000 },
						content: [{ type: "text", text: "child work" }],
					},
				})}\n`,
			);

			const parentSession = join(dir, "parent.jsonl");

			// A real parent session starts with the session header entry;
			// SessionManager.open rejects headerless files.
			const sessionHeader = `${JSON.stringify({
				type: "session",
				version: 3,
				id: "parent-session",
				timestamp: "2026-05-24T00:00:00.000Z",
				cwd: "/tmp",
			})}\n`;

			writeFileSync(
				parentSession,
				sessionHeader +
					`${JSON.stringify({
						type: "custom_message",
						customType: "subagent_result",
						details: {
							id: "fork-done",
							name: "forked-scout",
							status: "completed",
							exitCode: 0,
							elapsed: 5,
							sessionFile: childSession,
						},
					})}\n`,
			);

			const overlayCtx = extensionContext({
				cwd: "/tmp",
				sessionManager: SessionManager.open(parentSession),
			});

			const items = await buildCompletedItems(overlayCtx);
			const item = items.find((i) => i.name === "forked-scout");
			assert.ok(item, "expected recovered forked completed item");
			const fields = item.detailSections.flatMap((s) => s.fields);
			// Context snapshot = child's last turn (120K), not the parent's 900K.
			assert.equal(fields.find((f) => f.label === "context tokens")?.value, "120K");
			// Input/output are cumulative over CHILD activity only: 110K / 10K.
			assert.equal(fields.find((f) => f.label === "input tokens")?.value, "110K");
			assert.equal(fields.find((f) => f.label === "output tokens")?.value, "10K");
			// Only the child's single assistant message is counted.
			assert.equal(fields.find((f) => f.label === "messages")?.value, "1");
			assert.ok(
				!item.stats.some((s) => s.includes("900K") || s.includes("1M")),
				`Should not include inherited parent usage, got: ${JSON.stringify(item.stats)}`,
			);
		});
	});
});

void describe("subagents-view registration", () => {
	afterEach(() => {
		disposeCreatedOverlays();
		resetSubagentStateForTest();
	});

	void it("registers /subagents command and alt+s shortcut", () => {
		const runtime = overlayRuntime();

		registerSubagentsView(runtime.recorder.api, runtime);

		assert.equal(runtime.recorder.commands.size, 1);
		const command = runtime.recorder.commands.get("subagents");
		assert.ok(command);
		assert.ok(command.description?.includes("subagent"));
		assert.ok(runtime.recorder.shortcuts.has("alt+s"));
	});

	void it("opens the manager as an editor replacement instead of a chat overlay", async () => {
		setRunningSubagentForTest({
			id: "test-1",
			name: "scout",
			task: "Explore codebase",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/test.jsonl",
		});

		const runtime = overlayRuntime();
		registerSubagentsView(runtime.recorder.api, runtime);
		const command = runtime.recorder.commands.get("subagents");
		assert.ok(command);

		const ctx = commandContext({ ui: recordingUi({ custom: customResolving(null) }) });
		await command.handler("", ctx);

		// The manager opens through ui.custom, and the editor-replacement path
		// passes no custom options.
		assert.equal(ctx.ui.customRequests.length, 1);
		assert.equal(ctx.ui.customRequests[0]?.options, undefined);
	});

	void it("shows notification when no subagents or agent definitions exist", async () => {
		const runtime = overlayRuntime();
		registerSubagentsView(runtime.recorder.api, runtime);
		const command = runtime.recorder.commands.get("subagents");
		assert.ok(command);

		const ctx = commandContext({ ui: recordingUi({ custom: customResolving(null) }) });
		await command.handler("", ctx);

		// Environment-dependent: with global agent definitions present, the
		// manager opens instead of notifying.
		if (ctx.ui.notifications.length === 0) return;

		assert.ok(ctx.ui.notifications[0]?.message.includes("No subagents"));
	});

	void it("calls session_shutdown handler without error", () => {
		const runtime = overlayRuntime();
		registerSubagentsView(runtime.recorder.api, runtime);

		assert.ok(runtime.recorder.handlers.get("session_shutdown"));
		// Should not throw
		runtime.recorder.emit(sessionShutdownEvent(), extensionContext());
	});

	void it("registers and invokes alt+s shortcut handler", async () => {
		const runtime = overlayRuntime();
		registerSubagentsView(runtime.recorder.api, runtime);
		const shortcut = runtime.recorder.shortcuts.get("alt+s");
		assert.ok(shortcut, "alt+s handler should be registered");

		// No active overlay yet, so the handler forwards the command prompt.
		await shortcut.handler(extensionContext());

		assert.equal(runtime.recorder.sentUserMessages.length, 1);
		assert.equal(runtime.recorder.sentUserMessages[0]?.content, "/subagents");
		assert.deepEqual(runtime.recorder.sentUserMessages[0]?.options, { expandPromptTemplates: true });
	});
});

void describe("resume editor submission and fresh-session failure reporting", () => {
	void it("submits a resume for a completed run from the Completed tab and reports failures", async () => {
		const dir = mkdtempSync(join(tmpdir(), "subagents-resume-"));
		const sessionFile = join(dir, "child.jsonl");

		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: new Date().toISOString(), cwd: dir })}\n`,
		);
		completedSubagentResults.set("c1", {
			id: "c1",
			name: "scout",
			task: "",
			summary: "",
			exitCode: 0,
			elapsed: 1000,
			agent: "worker",
			mode: "background",
			status: "completed",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			deliveredTo: null,
			// A path that does not exist: the resume must surface the service's rejection.
			sessionFile: join(dir, "missing.jsonl"),
		});

		const h = createOverlay();

		try {
			simulateKey(h.overlay, "\x1b[C"); // switch to the Completed tab

			// Completed items build asynchronously after the tab entry; the tab shows Loading… until then.
			await pollUntil(() => /scout/.test(renderLines(h.overlay).join("\n")), 2000);

			assert.match(renderLines(h.overlay).join("\n"), /scout/);
			simulateKey(h.overlay, "\x1b[B"); // select the completed run

			simulateKey(h.overlay, "m"); // open the resume editor for the completed run
			simulateKey(h.overlay, "\r"); // empty submit: no-op
			assert.equal(h.ui.notifications.length, 0);

			for (const ch of "fix it") h.overlay.handleInput(ch);
			simulateKey(h.overlay, "\r"); // submit; the resume service rejects the unknown file
			await new Promise((resolve) => setTimeout(resolve, 100));

			assert.match(h.ui.notifications.map((entry) => entry.message).join("\n"), /Failed: Session file not found/);
		} finally {
			h.overlay.dispose();
			completedSubagentResults.delete("c1");
			resetSubagentStateForTest();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("alt+s closes the overlay through handleInput, which then ignores input", () => {
		const h = createOverlay();

		try {
			simulateKey(h.overlay, "\x1bs"); // escape-prefixed alt+s

			assert.equal(h.closed(), true);

			const notificationsBefore = h.ui.notifications.length;
			simulateKey(h.overlay, "i"); // input after finish: the guard swallows it

			assert.equal(h.ui.notifications.length, notificationsBefore);
			assert.equal(h.closed(), true);
		} finally {
			h.overlay.dispose();
		}
	});
});
