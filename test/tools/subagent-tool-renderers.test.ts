import type { ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { assert, describe, ExtensionRecorder, it } from "../support/index.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/tools/subagent-tools.ts";
import type { SubagentResult } from "../../src/types.ts";
import { stripAnsi } from "./overlay-harness.ts";
import { rendererTheme } from "../support/theme.ts";

const theme = rendererTheme();

/** A neutral runtime; renderers never call it, so every member stays inert. */
function subagentToolRuntime(): SubagentToolRuntime {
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
		muxUnavailableResult: () => ({ content: [{ type: "text", text: "mux" }], details: {} }),
	};
}

/** The registered spawn tool whose renderers these tests exercise. */
const spawnTool = (() => {
	const recorder = new ExtensionRecorder();

	registerSubagentCoreTools(recorder.api, (name) => name === "subagent", subagentToolRuntime());
	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return tool;
})();

/** The batch args the spawn call carries; only the per-child identity/agent names are read. */
interface SpawnRenderArgs {
	children?: Array<{ name?: string; agent?: string; task?: string }>;
}

function renderResult(
	result: Parameters<NonNullable<typeof spawnTool.renderResult>>[0],
	args?: SpawnRenderArgs,
	lastComponent?: Component,
): string {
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
	};

	const component = render(result, options, theme, context);

	return component
		.render(200)
		.map((line) => stripAnsi(line).replace(/\s+$/, ""))
		.join("\n")
		.replace(/\s+$/, "");
}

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
