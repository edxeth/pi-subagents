import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { completedSubagentResults, runningSubagents } from "../../src/child-run/state.ts";
import { wrapPlainText } from "../../src/text/overlay-rows.ts";
import { SubagentsOverlay } from "../../src/manager/subagents-overlay.ts";
import { registerSubagentsView } from "../../src/manager/subagents-view.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it } from "../support/index.ts";
import { commandContext, customResolving, recordingUi } from "../support/extension-context.ts";
import {
	createOverlay,
	disposeCreatedOverlays,
	overlayRuntime,
	renderText,
	stripAnsi,
} from "../support/overlay-harness.ts";
import { resetSubagentState, setRunningSubagent } from "../support/running-subagents.ts";

function simulateKey(overlay: SubagentsOverlay, key: string) {
	overlay.handleInput(key);
}

function renderLines(overlay: SubagentsOverlay, width = 80) {
	return overlay.render(width);
}

function pressUp(overlay: SubagentsOverlay) {
	simulateKey(overlay, "\x1b[A");
}

function pressDown(overlay: SubagentsOverlay) {
	simulateKey(overlay, "\x1b[B");
}

function pressLeft(overlay: SubagentsOverlay) {
	simulateKey(overlay, "\x1b[D");
}

function pressRight(overlay: SubagentsOverlay) {
	simulateKey(overlay, "\x1b[C");
}

function runningScout(id: string, name: string, fields: Partial<RunningSubagent> = {}) {
	const scout: RunningSubagent = {
		id,
		name,
		task: "Explore codebase",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		honorsOperatorStop: true,
		sessionFile: `/tmp/${id}.jsonl`,
		...fields,
	};

	return scout;
}

function selectedRows(overlay: SubagentsOverlay) {
	return renderLines(overlay)
		.map(stripAnsi)
		.flatMap((line) => /▸ \S+ (\S+)/.exec(line)?.[1] ?? []);
}

function useAgentDir(name: string) {
	const dir = createTestDir();
	mkdirSync(join(dir, "agents"));
	writeFileSync(
		join(dir, "agents", `aaa-${name}.md`),
		`---\nname: aaa-${name}\ndescription: ${name} test agent\n---\n\nBody.`,
	);
	process.env.PI_CODING_AGENT_DIR = dir;
}

void describe("subagents-view overlay", () => {
	afterEach(() => {
		disposeCreatedOverlays();
		resetSubagentState();
	});

	void describe("empty states", () => {
		void it("says that no agent has completed yet on an empty Completed tab", () => {
			const { overlay } = createOverlay();
			pressRight(overlay);
			assert.match(renderText(overlay), /No completed agents yet\./);
		});
	});

	void describe("tab navigation", () => {
		void it("does not go left past Running tab", () => {
			const { overlay } = createOverlay();
			pressLeft(overlay);
			const text = renderText(overlay);
			assert.ok(text.includes("No agents running."), `Expected the Running tab body in:\n${text}`);
		});

		void it("does not go right past Agents tab", () => {
			useAgentDir("last-tab");
			const { overlay } = createOverlay();
			pressRight(overlay);
			pressRight(overlay);
			pressRight(overlay);
			const text = renderText(overlay);
			assert.ok(text.includes("aaa-last-tab"), `Expected the Agents tab body in:\n${text}`);
		});
	});

	void describe("item navigation", () => {
		void it("kills the selected running subagent with k instead of moving selection", async () => {
			const firstAbort = new AbortController();
			const secondAbort = new AbortController();
			setRunningSubagent(runningScout("test-1", "first-scout", { abortController: firstAbort }));
			setRunningSubagent(runningScout("test-2", "second-scout", { abortController: secondAbort }));

			const { overlay } = createOverlay();

			simulateKey(overlay, "k");
			assert.match(renderText(overlay), /Stop first-scout/);
			assert.equal(firstAbort.signal.aborted, false);

			simulateKey(overlay, "\r");
			await new Promise((resolve) => setImmediate(resolve));

			assert.equal(firstAbort.signal.aborted, true);
			assert.equal(secondAbort.signal.aborted, false);
		});

		void it("gives the stop the operator's note and wake choice, which the run keeps for its report", async () => {
			const running = runningScout("test-1", "scout", { abortController: new AbortController() });
			setRunningSubagent(running);

			const { overlay } = createOverlay();
			simulateKey(overlay, "k");

			for (const key of "wrong branch") simulateKey(overlay, key);
			simulateKey(overlay, "\t");
			simulateKey(overlay, "\r");
			await new Promise((resolve) => setImmediate(resolve));

			assert.deepEqual(running.operatorStop, { by: "operator", note: "wrong branch", wake: false });
		});

		void it("offers no wake choice for a child the parent waits on, which goes on with the result anyway", () => {
			setRunningSubagent(runningScout("test-1", "scout", { allowSteerDelivery: false }));

			const { overlay } = createOverlay();
			simulateKey(overlay, "k");
			assert.doesNotMatch(renderText(overlay), /Don't wake/);
		});

		void it("stops neither an ended child nor the one that took its id when Enter comes before the list reloads", async () => {
			const ended = new AbortController();
			const successor = new AbortController();
			setRunningSubagent(runningScout("test-1", "scout", { abortController: ended }));

			const { overlay, ui } = createOverlay();
			simulateKey(overlay, "k");
			setRunningSubagent(runningScout("test-1", "scout", { abortController: successor }));
			simulateKey(overlay, "\r");
			await new Promise((resolve) => setImmediate(resolve));

			assert.deepEqual([ended.signal.aborted, successor.signal.aborted], [false, false]);
			assert.match(ui.notifications[0]?.message ?? "", /already ended/);
		});

		void it("asks a child of an earlier build, whose report knows neither, for no note and no wake choice", () => {
			setRunningSubagent(runningScout("test-1", "scout", { honorsOperatorStop: undefined }));

			const { overlay } = createOverlay();
			simulateKey(overlay, "k");
			assert.match(renderText(overlay), /Stop scout/);
			assert.doesNotMatch(renderText(overlay), /note for the agent|Don't wake/);
		});

		void it("leaves the stop form when its child ends by itself, and stops nothing else", (t) => {
			t.mock.timers.enable({ apis: ["setInterval"] });
			const other = new AbortController();
			setRunningSubagent(runningScout("test-1", "scout"));
			setRunningSubagent(runningScout("test-2", "reviewer", { abortController: other }));

			const { overlay, ui } = createOverlay();
			simulateKey(overlay, "k");
			runningSubagents.delete("test-1");
			t.mock.timers.tick(1000);
			simulateKey(overlay, "\r");

			assert.equal(other.signal.aborted, false);
			assert.match(ui.notifications[0]?.message ?? "", /scout already ended/);
		});

		void it("opened for one stop, closes with the form, both after a stop and after Escape", () => {
			for (const key of ["\r", "\x1b"]) {
				setRunningSubagent(runningScout("test-1", "first"));
				setRunningSubagent(runningScout("test-2", "second"));
				const { overlay, closed } = createOverlay();

				overlay.openOnlyStop("test-2");
				assert.match(renderText(overlay), /Stop second/);
				simulateKey(overlay, key);
				assert.equal(closed(), true);
			}
		});

		void it("cancels the stop form with Escape", async () => {
			const abortController = new AbortController();
			setRunningSubagent(runningScout("test-1", "scout", { abortController }));

			const { overlay } = createOverlay();
			simulateKey(overlay, "k");
			simulateKey(overlay, "\x1b");
			await new Promise((resolve) => setImmediate(resolve));

			assert.equal(abortController.signal.aborted, false);
			const text = renderText(overlay);
			assert.ok(text.includes("scout"));
			assert.ok(!text.includes("Stop scout"));
		});

		void it("uses the per-message context snapshot, not cumulative totalTokens, for the ctx ratio", () => {
			setRunningSubagent(
				runningScout("test-1", "scout", {
					totalTokens: 1_800_000,
					contextTokens: 171_000,
					modelContextWindow: 1_000_000,
				}),
			);

			const { overlay } = createOverlay();
			assert.match(renderText(overlay), /171K\/1M ctx/);
		});

		void it("shows the definition's model and the override that replaced it, from the launch record in the session file", () => {
			const sessionFile = join(createTestDir(), "child.jsonl");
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
			setRunningSubagent(runningScout("test-1", "scout", { sessionFile }));

			const { overlay } = createOverlay({ rows: 100 });
			simulateKey(overlay, "i");
			const text = renderText(overlay);
			assert.match(text, /^ +model +openai-rift\/gpt-5\.4-mini\b/m);
			assert.match(text, /^ +allow-model-override +true\b/m);
			assert.match(text, /^ +override-model +zai-messages\/glm-5\.1\b/m);
		});

		void it("marks the selected item and moves the mark down with the down arrow", () => {
			setRunningSubagent(runningScout("test-1", "scout"));
			setRunningSubagent(runningScout("test-2", "reviewer"));

			const { overlay } = createOverlay();
			assert.deepEqual(selectedRows(overlay), ["scout"], "the first item starts selected");

			pressDown(overlay);
			assert.deepEqual(selectedRows(overlay), ["reviewer"]);
		});

		void it("does not go above the first item", () => {
			setRunningSubagent(runningScout("test-1", "scout"));
			setRunningSubagent(runningScout("test-2", "reviewer"));

			const { overlay } = createOverlay();
			pressUp(overlay);
			assert.deepEqual(selectedRows(overlay), ["scout"]);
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
		void it("keeps the detail of an agent that left the running list, also after the list reloads", (t) => {
			t.mock.timers.enable({ apis: ["setInterval"] });
			setRunningSubagent(runningScout("test-1", "scout"));

			const { overlay, tui } = createOverlay();
			simulateKey(overlay, "i");
			runningSubagents.clear();
			const drawsBefore = tui.renderRequests;
			t.mock.timers.tick(1000);
			assert.equal(tui.renderRequests, drawsBefore + 1, "the list reloaded");
			const text = renderText(overlay);
			assert.match(text, /▸ scout/);
			assert.match(text, /─ Identity ─/);
		});

		void it("closes detail view with Escape, back on the tab it was opened from", () => {
			setRunningSubagent(runningScout("test-1", "scout"));

			const { overlay } = createOverlay();
			simulateKey(overlay, "i");
			pressLeft(overlay);
			simulateKey(overlay, "\x1b");
			const text = renderText(overlay);
			assert.doesNotMatch(text, /Identity/);
			assert.deepEqual(selectedRows(overlay), ["scout"], "back on the Running list");
			assert.match(text, /k kill/);
		});
	});

	void describe("footer hints", () => {
		void it("shows resume hint on Completed tab", () => {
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
				const text = renderText(overlay);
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
			const text = renderText(overlay);
			assert.ok(text.includes("aaa-details-hint"), `Expected the agent row in:\n${text}`);
			assert.ok(text.includes("Enter details"), `Expected "Enter details" hint in:\n${text}`);
		});
	});

	void describe("close", () => {
		void it("closes overlay with Escape", () => {
			const harness = createOverlay();

			simulateKey(harness.overlay, "\x1b");
			assert.equal(harness.closed(), true);
		});

		void it("closes with Alt+S and then ignores input", () => {
			const { overlay, tui, closed } = createOverlay();
			simulateKey(overlay, "\x1bs");
			assert.equal(closed(), true);

			const drawsBefore = tui.renderRequests;
			const shown = renderText(overlay);
			pressRight(overlay);
			assert.equal(tui.renderRequests, drawsBefore);
			assert.equal(renderText(overlay), shown);
		});

		void it("stops reloading and redrawing once it is closed", (t) => {
			t.mock.timers.enable({ apis: ["setInterval"] });
			const { overlay, tui } = createOverlay();
			t.mock.timers.tick(1000);
			assert.equal(tui.renderRequests, 1, "an open overlay redraws each second");

			simulateKey(overlay, "\x1b");
			const drawsAtClose = tui.renderRequests;
			t.mock.timers.tick(5000);
			assert.equal(tui.renderRequests, drawsAtClose);
		});
	});

	void describe("runtime stats rendering", () => {
		void it("shows the resolved model ref in the running list row", () => {
			setRunningSubagent(runningScout("test-1", "scout", { modelRef: "zai-messages/glm-5.1:high" }));

			const { overlay } = createOverlay();
			assert.match(renderText(overlay), /scout · zai-messages\/glm-5\.1:high/);
		});
	});
});

void describe("subagents-view registration", () => {
	afterEach(() => {
		disposeCreatedOverlays();
		resetSubagentState();
	});

	void it("opens the manager as an editor replacement instead of a chat overlay", async () => {
		setRunningSubagent(runningScout("test-1", "scout"));

		const runtime = overlayRuntime();
		registerSubagentsView(runtime.recorder.api, runtime);
		const command = runtime.recorder.commands.get("subagents");
		assert.ok(command);

		const ctx = commandContext({ ui: recordingUi({ custom: customResolving(null) }) });
		await command.handler("", ctx);

		assert.equal(ctx.ui.customRequests.length, 1);
		assert.equal(ctx.ui.customRequests[0]?.options, undefined);
	});

	void it("shows notification when no subagents or agent definitions exist", async () => {
		process.env.PI_CODING_AGENT_DIR = createTestDir();
		const runtime = overlayRuntime();
		registerSubagentsView(runtime.recorder.api, runtime);
		const command = runtime.recorder.commands.get("subagents");
		assert.ok(command);

		const ctx = commandContext({ ui: recordingUi({ custom: customResolving(null) }) });
		await command.handler("", ctx);

		assert.equal(ctx.ui.customRequests.length, 0);
		assert.ok(ctx.ui.notifications[0]?.message.includes("No subagents"));
	});
});
