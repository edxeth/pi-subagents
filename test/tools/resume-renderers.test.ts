import type { ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerSubagentResumeTool, type ResumeToolRuntime } from "../../src/tools/resume-tool.ts";
import { stripAnsi } from "./overlay-harness.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	ExtensionRecorder,
	it,
	writeSubagentLaunchMetadataEntryForTest,
} from "../support/index.ts";
import { rendererTheme } from "../support/theme.ts";

const theme = rendererTheme();

let dir: string | undefined;

afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

/** A neutral resume runtime; renderers never call it, execute fixtures do. */
function resumeToolRuntime(): ResumeToolRuntime {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	return {
		isMuxAvailable: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		wireSubagentSteerBack: () => {},
		getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
	};
}

/** The resume args the renderers read from the call. */
interface ResumeRenderArgs {
	sessionFile: string;
	name?: string;
	agent?: string;
	task?: string;
}

/** A recorded tool definition whose renderers must exist for these tests. */
const resumeTool = (() => {
	const recorder = new ExtensionRecorder();

	registerSubagentResumeTool(recorder.api, () => true, resumeToolRuntime());
	const tool = recorder.tools.get("subagent_resume");

	if (!tool) throw new Error("subagent_resume tool was not registered");

	return tool;
})();

function renderCall(args: ResumeRenderArgs, lastComponent?: Text): Component {
	const render = resumeTool.renderCall;

	if (!render) throw new Error("subagent_resume must register a call renderer");

	return render(args, theme, renderContext(args, lastComponent));
}

function renderResult(
	result: Parameters<NonNullable<typeof resumeTool.renderResult>>[0],
	lastComponent?: Text,
): Component {
	const render = resumeTool.renderResult;

	if (!render) throw new Error("subagent_resume must register a result renderer");

	const options: ToolRenderResultOptions = { expanded: false, isPartial: false };

	return render(result, options, theme, renderContext({ sessionFile: "/tmp/child.jsonl" }, lastComponent));
}

/** A render context like the TUI hands tool renderers. */
function renderContext(args: ResumeRenderArgs, lastComponent?: Text) {
	return {
		args,
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent,
		state: undefined,
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: true,
		showImages: false,
		isError: false,
	};
}

/** The plain text a rendered component shows, ANSI stripped and line padding removed. */
function renderedText(component: Component): string {
	return component
		.render(400)
		.map((line) => stripAnsi(line).replace(/\s+$/, ""))
		.join("\n")
		.replace(/\s+$/, "");
}

/** A real session file plus persisted launch metadata the renderers may read. */
async function sessionWithMetadata(name: string, agent: string): Promise<string> {
	dir ??= createTestDir();
	const sessionFile = join(dir, `child-${name}.jsonl`);

	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00Z", cwd: dir })}\n`,
	);

	await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
		version: 1,
		timestamp: "2026-01-02T03:04:05.000Z",
		name,
		mode: "background",
		sessionMode: "lineage-only",
		parentClosePolicy: "terminate",
		async: true,
		denyTools: [],
		noSession: false,
		noContextFiles: false,
		boundarySystemPrompt: false,
		agentConfigDir: dir,
		cwd: "/tmp",
		agent,
	});

	return sessionFile;
}

void describe("subagent_resume renderCall", () => {
	void it("renders the arrow header with the default handle when no name is given", () => {
		const text = renderedText(renderCall({ sessionFile: "/tmp/child.jsonl" }));

		assert.equal(text, "▸ Resume subagent");
	});

	void it("uses the requested name unless it is the literal Resume default", () => {
		const custom = renderedText(renderCall({ sessionFile: "/tmp/child.jsonl", name: "night-scout" }));

		assert.equal(custom, "▸ Resume night-scout");

		const defaulted = renderedText(renderCall({ sessionFile: "/tmp/child.jsonl", name: "Resume" }));

		assert.equal(defaulted, "▸ Resume subagent");
	});

	void it("adds the agent badge from the request args", () => {
		const text = renderedText(renderCall({ sessionFile: "/tmp/child.jsonl", agent: "scout" }));

		assert.equal(text, "▸ Resume subagent (scout)");
	});

	void it("overrides name and agent from the persisted launch metadata", async () => {
		const sessionFile = await sessionWithMetadata("meta-named", "meta-agent");
		const text = renderedText(renderCall({ sessionFile }));

		assert.equal(text, "▸ Resume meta-named (meta-agent)");
	});

	void it("leaves an unreadable session's metadata alone", () => {
		const text = renderedText(renderCall({ sessionFile: "/tmp/definitely-missing.jsonl" }));

		assert.equal(text, "▸ Resume subagent");
	});

	void it("appends an expandable task preview", () => {
		const text = renderedText(renderCall({ sessionFile: "/tmp/child.jsonl", task: "Finish the auth work" }));

		assert.equal(text, "▸ Resume subagent\nFinish the auth work");
	});

	void it("reuses the caller's last Text component in place", () => {
		const reused = new Text("", 0, 0);
		const returned = renderCall({ sessionFile: "/tmp/child.jsonl" }, reused);

		assert.equal(returned, reused);
	});
});

void describe("subagent_resume renderResult", () => {
	void it("renders an empty placeholder while the resume is starting", () => {
		const component = renderResult({
			content: [{ type: "text", text: "started" }],
			details: { status: "started" },
		});

		assert.equal(renderedText(component), "");
	});

	void it("renders the completion block for a finished resume", () => {
		const component = renderResult({
			content: [{ type: "text", text: 'Sub-agent "scout" completed (5.0s).\n\nAll done.' }],
			details: { status: "completed", name: "scout", exitCode: 0, elapsed: 5, summary: "All done." },
		});

		const text = renderedText(component);

		assert.match(text, /✓ scout — completed \(5s\)/);
		assert.match(text, /All done\./);
	});

	void it("dims the first text content for non-terminal statuses", () => {
		const component = renderResult({ content: [{ type: "text", text: "partial output" }], details: {} });

		assert.equal(renderedText(component), "partial output");
	});

	void it("falls back to no text when the first content block is not text", () => {
		const component = renderResult({
			content: [{ type: "image", data: "x", mimeType: "image/png" }],
			details: {},
		});

		assert.equal(renderedText(component), "");
	});

	void it("reuses the caller's last Text component for completions", () => {
		const reused = new Text("", 0, 0);

		const returned = renderResult(
			{
				content: [{ type: "text", text: "done" }],
				details: { status: "completed", name: "scout", exitCode: 0, elapsed: 1 },
			},
			reused,
		);

		assert.equal(returned, reused);
		assert.match(renderedText(returned), /✓ scout/);
	});
});
