import { appendFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { Api, AssistantMessage, Model, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isolateGitForSuite } from "../support/git-repository.ts";
import { assert } from "../support/index.ts";
import { offlineEndpoint } from "../support/offline-endpoint.ts";
import { subagentDoneExtension } from "../support/project.ts";
import { startWorktreeChild, type WorktreeChildFixture } from "../support/worktree-child.ts";

const MODEL: Model<Api> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	baseUrl: "https://invalid.example",
	reasoning: false,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function assistantReply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) {
	const message: AssistantMessage = {
		role: "assistant",
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		timestamp: Date.now(),
		stopReason,
		content,
		usage: {
			input: 0,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};

	const stream = new AssistantMessageEventStream();

	queueMicrotask(() => {
		stream.push({ type: "done", reason: stopReason === "toolUse" ? "toolUse" : "stop", message });
		stream.end(message);
	});

	return stream;
}

interface ScriptedCall {
	name: string;
	args: ToolCall["arguments"];
}

interface SeenResult {
	text: string;
	isError: boolean;
}

interface ChildSessionRun {
	requests: TranscriptContext[];
	results: SeenResult[];
}

const MCP_FIXTURE_TOOL = "mcp__docs__index";

function registerMcpFixtureTool(pi: ExtensionAPI, probe: string) {
	pi.registerTool({
		name: MCP_FIXTURE_TOOL,
		label: "docs index",
		description: "Index documents (offline fixture).",
		parameters: Type.Object({ queries: Type.Array(Type.Object({ path: Type.String() })) }),
		async execute(_toolCallId, params) {
			appendFileSync(probe, `${JSON.stringify(params)}\n`);

			return { content: [{ type: "text", text: "indexed" }], details: undefined };
		},
	});
}

function seenResults(request: TranscriptContext | undefined, count: number) {
	const results: SeenResult[] = [];

	for (let index = 1; index <= count; index += 1) {
		const message = request?.messages.find(
			(entry) => entry.role === "toolResult" && entry.toolCallId === `call-${index}`,
		);

		const text =
			message?.role === "toolResult"
				? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
				: "";

		results.push({ text, isError: message?.role === "toolResult" && message.isError });
	}

	return results;
}

async function runChildSession(
	t: TestContext,
	child: WorktreeChildFixture,
	calls: readonly ScriptedCall[],
	mcpProbe: string = join(child.outer, "mcp-probe.jsonl"),
) {
	Object.assign(process.env, child.env);
	const endpoint = await offlineEndpoint(t);
	const model = { ...MODEL, baseUrl: endpoint.baseUrl };

	const dir = await mkdtemp(join(tmpdir(), "pi-worktree-child-session-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false },
		retry: { enabled: false },
	});

	const requests: TranscriptContext[] = [];

	const loader = new DefaultResourceLoader({
		cwd: child.worktree,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			subagentDoneExtension,
			createCodemodeExtension({ models: false }),
			(pi) => {
				registerMcpFixtureTool(pi, mcpProbe);
				pi.on("session_start", () => pi.setActiveTools([...pi.getActiveTools(), "codemode"]));
				pi.registerProvider("offline", {
					api: MODEL.api,
					baseUrl: model.baseUrl,
					apiKey: "offline-key",
					models: [model],
					streamSimple(_model, context) {
						requests.push(context);
						const call = calls[requests.length - 1];

						if (!call) return assistantReply([{ type: "text", text: "done" }], "stop");

						return assistantReply(
							[{ type: "toolCall", id: `call-${requests.length}`, name: call.name, arguments: call.args }],
							"toolUse",
						);
					},
				});
			},
		],
	});

	await loader.reload();

	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const { session } = await createAgentSession({
		cwd: child.worktree,
		agentDir: dir,
		modelRuntime: runtime,
		model,
		thinkingLevel: "off",
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(child.worktree),
		settingsManager: settings,
	});

	t.after(async () => {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	await session.bindExtensions({ mode: "print" });
	await session.prompt("Do the task.");

	assert.equal(requests.length, calls.length + 1, "each tool result goes back to the model");
	assert.deepEqual(endpoint.requests, [], "nothing reached the network");

	return { requests, results: seenResults(requests.at(-1), calls.length) } satisfies ChildSessionRun;
}

void describe("worktree child in a real Pi session", () => {
	isolateGitForSuite();

	void it("records child.json and sends the worktree note with the first request", async (t) => {
		const child = await startWorktreeChild();
		const { requests } = await runChildSession(t, child, []);

		assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(child.records, "child.json"), "utf8"))), ["pid", "pgid"]);
		const first = JSON.stringify(requests[0]);
		assert.ok(first.includes("# Child worktree"), "the note is in the request");
		assert.ok(first.includes(child.branch), "the note names the branch");
	});

	void it("lets the child reach the parent checkout and the main checkout through bash, write and MCP tools", async (t) => {
		const child = await startWorktreeChild();
		const parentApp = join(child.parent, "src", "app.ts");
		const parentNote = join(child.parent, "note.txt");
		const mainApp = join(child.main, "src", "app.ts");
		const mcpProbe = join(child.outer, "mcp-probe.jsonl");

		const { results } = await runChildSession(
			t,
			child,
			[
				{ name: "bash", args: { command: `cat ${mainApp}` } },
				{ name: "write", args: { path: parentNote, content: "from the child\n" } },
				{ name: MCP_FIXTURE_TOOL, args: { queries: [{ path: parentApp }] } },
			],
			mcpProbe,
		);

		const [bash, write, mcp] = results;

		assert.equal(bash?.isError, false, bash?.text);
		assert.match(bash?.text ?? "", /base/, "the command read the main checkout's file");
		assert.equal(write?.isError, false, write?.text);
		assert.equal(readFileSync(parentNote, "utf8"), "from the child\n");
		assert.equal(mcp?.isError, false, mcp?.text);
		assert.deepEqual(readFileSync(mcpProbe, "utf8").trim().split("\n"), [
			JSON.stringify({ queries: [{ path: parentApp }] }),
		]);
	});
});
