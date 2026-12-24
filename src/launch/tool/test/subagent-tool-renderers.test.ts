import type { ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../subagent-tools.ts";
import type { SubagentResult } from "../../../types.ts";
import { stripAnsi } from "../../../../test/support/overlay-harness.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../../test/support/theme.ts";

const theme = rendererTheme();

function subagentToolRuntime() {
	const emptyResult: SubagentResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	return {
		loadAgentDefaults: () => ({ spawning: true }),
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: async () => {
			throw new Error("renderers never launch");
		},
		launchSubagent: async () => {
			throw new Error("renderers never launch");
		},
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
		stopRunningSubagent: async () => {},
	} satisfies SubagentToolRuntime;
}

const spawnTool = (() => {
	const recorder = new ExtensionRecorder();

	registerSubagentCoreTools(recorder.api, (name) => name === "subagent", subagentToolRuntime());
	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return tool;
})();

interface SpawnRenderArgs {
	children?: unknown;
	name?: string;
	agent?: string;
	task?: string;
}

function renderResult(
	result: Parameters<NonNullable<typeof spawnTool.renderResult>>[0],
	args?: SpawnRenderArgs,
	lastComponent?: Component,
) {
	const render = spawnTool.renderResult;

	if (!render) throw new Error("subagent tool must register a result renderer");

	const options: ToolRenderResultOptions = { expanded: false, isPartial: false };

	const context = {
		args,
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent,
		state: undefined,
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 1,
		...RENDER_KEY_HINTS,
	};

	const component = render(result, options, theme, context);

	return component
		.render(200)
		.map((line) => stripAnsi(line).replace(/\s+$/, ""))
		.join("\n")
		.replace(/\s+$/, "");
}

function renderCall(args: SpawnRenderArgs) {
	const render = spawnTool.renderCall;

	if (!render) throw new Error("subagent tool must register a call renderer");

	const context = {
		args,
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent: undefined,
		state: undefined,
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 1,
		...RENDER_KEY_HINTS,
	};

	const component = render(args, theme, context);

	return component
		.render(200)
		.map((line) => stripAnsi(line).replace(/\s+$/, ""))
		.join("\n");
}

void describe("subagent spawn renderCall", () => {
	void it("renders a batch header plus per-child name, agent, and task preview lines", () => {
		const reused = new Text("", 0, 0);
		const render = spawnTool.renderCall;

		if (!render) throw new Error("subagent tool must register a call renderer");

		const context = {
			args: {
				children: [
					{ name: "batch-one", agent: "worker-a", task: "Probe the auth flow" },
					{ task: "Second unamed child" },
					{ name: "batch-three", agent: "worker-a", task: "Third task" },
				],
			},
			toolCallId: "call-1",
			invalidate: () => {},
			lastComponent: reused,
			state: undefined,
			cwd: "/tmp",
			executionStarted: true,
			argsComplete: true,
			isPartial: false,
			expanded: false,
			showImages: false,
			isError: false,
			durationMs: undefined,
			outputPad: 1,
			...RENDER_KEY_HINTS,
		};

		const component = render(context.args, theme, context);

		const text = component
			.render(200)
			.map((line) => stripAnsi(line).replace(/\s+$/, ""))
			.join("\n");

		assert.equal(component, reused, "renderCall must reuse the caller's last Text component");
		assert.match(text, /Launch/);
		assert.match(text, /3 agents/);
		assert.match(text, /batch-one/);
		assert.match(text, /\(worker-a\)/);
		assert.match(text, /Probe the auth flow/);
		assert.match(text, /Probe the auth flow\n\nsubagent/);
		assert.match(text, /Second unamed child\n\nbatch-three/);
		assert.doesNotMatch(text, /\n\n\n/);
		assert.match(text, /subagent/);
		assert.match(text, /Second unamed child/);
		assert.doesNotMatch(text, /\(undefined\)/);
	});

	void it("shows a batch's shared task once, before the children and their own tasks", () => {
		const text = renderCall({
			task: "Shared brief",
			children: [
				{ name: "batch-one", agent: "worker-a" },
				{ name: "batch-two", agent: "worker-a", task: "Angle: tokens" },
			],
		});

		assert.match(
			text,
			/Launch 2 agents\n\nShared brief\n\nbatch-one \(worker-a\)\n\nbatch-two \(worker-a\)\nAngle: tokens$/,
		);
	});

	void it("shows the shared task once when a child's own task repeats it", () => {
		const text = renderCall({
			task: "Shared brief",
			children: [
				{ name: "batch-one", agent: "worker-a", task: "Shared brief" },
				{ name: "batch-two", agent: "worker-a", task: "Shared brief\n\nAngle: tokens" },
			],
		});

		assert.match(
			text,
			/Launch 2 agents\n\nShared brief\n\nbatch-one \(worker-a\)\n\nbatch-two \(worker-a\)\nAngle: tokens$/,
		);
	});

	void it("names every child below the header when all children share the prompt", () => {
		const text = renderCall({
			task: "Shared brief",
			children: [
				{ name: "batch-one", agent: "worker-a" },
				{ name: "batch-two", agent: "worker-a", task: "Shared brief" },
				{ name: "batch-three", agent: "worker-a" },
			],
		});

		assert.match(text, /^▸ Launch 3 agents\n\nbatch-one, batch-two, batch-three \(worker-a\)\nShared brief$/);
	});

	void it("tags each name below the header when children that share the prompt run different agents", () => {
		const text = renderCall({
			task: "Shared brief",
			children: [
				{ name: "batch-one", agent: "worker-a" },
				{ name: "batch-two", agent: "worker-b" },
			],
		});

		assert.match(text, /^▸ Launch 2 agents\n\nbatch-one \(worker-a\), batch-two \(worker-b\)\nShared brief$/);
	});

	void it("labels a batch child with the agent shared at the top level", () => {
		const text = renderCall({ agent: "worker-a", task: "Shared brief", children: [{ name: "batch-one" }] });

		assert.match(text, /^▸ Launch 1 agent\n\nbatch-one \(worker-a\)\nShared brief$/);
	});

	void it("draws a batch header while a child's streamed task is not text yet", () => {
		const text = renderCall({ task: "Shared brief", children: [{ name: "batch-one", agent: "worker-a", task: 7 }] });

		assert.match(text, /^▸ Launch 1 agent\n\nbatch-one \(worker-a\)\nShared brief$/);
	});

	void it("renders a single launch call even when children carries non-array garbage", () => {
		const text = renderCall({
			name: "solo-scout",
			agent: "worker-a",
			task: "Scout it",
			children: "garbage",
		});

		assert.match(text, /Launch/);
		assert.match(text, /solo-scout/);
		assert.match(text, /\(worker-a\)/);
		assert.match(text, /Scout it/);
		assert.doesNotMatch(text, /agents/);
	});

	void it("renders a single launch call with name, agent, and task preview", () => {
		const text = renderCall({ name: "solo-scout", agent: "worker-a", task: "Scout it" });

		assert.match(text, /Launch/);
		assert.match(text, /solo-scout/);
		assert.match(text, /\(worker-a\)/);
		assert.match(text, /Scout it/);
		assert.doesNotMatch(text, /agents/);
	});
});

void describe("subagent spawn renderResult", () => {
	void it("renders one header and summary per batch child from details and call args", () => {
		const text = renderResult(
			{
				content: [{ type: "text", text: "launched" }],
				details: {
					status: "batch",
					children: [
						{ name: "alpha", agent: "scout", elapsed: 5, exitCode: 0, summary: "found the bug" },
						{ name: "beta", agent: "worker", elapsed: 1, exitCode: 0, summary: "wrote the fix" },
					],
				},
			},
			{
				children: [
					{ name: "alpha", agent: "scout" },
					{ name: "beta", agent: "worker" },
				],
			},
		);

		assert.match(text, /alpha/);
		assert.match(text, /found the bug/);
		assert.match(text, /beta/);
		assert.match(text, /wrote the fix/);
	});

	void it("renders batch-shaped details with a non-batch status as empty", () => {
		const text = renderResult({
			content: [{ type: "text", text: "x" }],
			details: { status: "started", children: [{ name: "alpha" }] },
		});

		assert.equal(text, "");
	});

	void it("renders an empty placeholder for non-terminal single-launch statuses", () => {
		assert.equal(renderResult({ content: [{ type: "text", text: "started" }], details: { status: "started" } }), "");
		assert.equal(renderResult({ content: [], details: {} }), "");
	});

	void it("routes every terminal status, including failures and cancels, through the completion renderer", () => {
		for (const status of ["completed", "failed", "cancelled"]) {
			const text = renderResult({
				content: [{ type: "text", text: "done" }],
				details: { status, name: "scout", exitCode: 0, elapsed: 4, summary: "Ended." },
			});

			assert.match(text, /scout/);
			assert.match(text, /Ended\./);
		}
	});

	void it("routes terminal single-launch statuses through the shared completion renderer", () => {
		const text = renderResult({
			content: [{ type: "text", text: "done" }],
			details: { status: "completed", name: "scout", exitCode: 0, elapsed: 4, summary: "All finished." },
		});

		assert.match(text, /✓ scout — completed \(4s\)/);
		assert.match(text, /All finished\./);
	});

	void it("reuses the caller's last Text component for batch results", () => {
		const reused = new Text("", 0, 0);
		const render = spawnTool.renderResult;

		if (!render) throw new Error("subagent tool must register a result renderer");

		const context = {
			args: { children: [{ name: "alpha" }] },
			toolCallId: "call-1",
			invalidate: () => {},
			lastComponent: reused,
			state: undefined,
			cwd: "/tmp",
			executionStarted: true,
			argsComplete: true,
			isPartial: false,
			expanded: false,
			showImages: false,
			isError: false,
			durationMs: undefined,
			outputPad: 1,
			...RENDER_KEY_HINTS,
		};

		const returned = render(
			{
				content: [{ type: "text", text: "launched" }],
				details: { status: "batch", children: [{ name: "alpha", elapsed: 1, exitCode: 0, summary: "s" }] },
			},
			{ expanded: false, isPartial: false },
			theme,
			context,
		);

		assert.equal(returned, reused);
		assert.match(
			returned
				.render(200)
				.map((line) => stripAnsi(line))
				.join("\n"),
			/alpha/,
		);
	});
});
