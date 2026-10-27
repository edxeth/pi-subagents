import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
import { assert, subagentDoneExtension } from "../support/index.ts";
import { startWorktreeChild, type WorktreeChildFixture } from "../support/worktree-child.ts";

/**
 * A worktree child in a real Pi session, no model: the mandatory child
 * extension loads as on every launch, and an offline provider answers with a
 * scripted tool calls, one per turn. This proves the Pi side of the wiring
 * that the recorder suites cannot: Pi awaits the `session_start` write,
 * renders the note into the request, runs a real `codemode` script whose
 * nested call reaches the guard, and turns each block into the tool result the
 * model sees without running the tool. Expected results: README "The guard".
 */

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

/** One tool call the offline model makes, in its own turn. */
interface ScriptedCall {
	name: string;
	args: ToolCall["arguments"];
}

/** What the model saw back for one scripted call. */
interface SeenResult {
	text: string;
	isError: boolean;
}

interface ChildSessionRun {
	requests: TranscriptContext[];
	/** Tool results by scripted call, in script order. */
	results: SeenResult[];
}

/** The name an MCP server's tool has in Pi: `mcp__<server>__<tool>`. */
const MCP_FIXTURE_TOOL = "mcp__docs__index";

/**
 * An offline stand-in for an MCP tool: a custom tool registered by an
 * extension, with paths nested in objects inside an array, as MCP inputs
 * often are. Each run appends its input to `probe`, so a test sees whether it ran.
 */
function registerMcpFixtureTool(pi: ExtensionAPI, probe: string): void {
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

function seenResults(request: TranscriptContext | undefined, count: number): SeenResult[] {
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

/**
 * Run one prompt in a worktree child's session whose model makes `calls`,
 * one per turn, then stops. `codemode` and the MCP fixture tool are active
 * next to Pi's built-in tools.
 */
async function runChildSession(
	t: TestContext,
	child: WorktreeChildFixture,
	calls: readonly ScriptedCall[],
	mcpProbe: string = join(child.outer, "mcp-probe.jsonl"),
): Promise<ChildSessionRun> {
	Object.assign(process.env, child.env);
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in worktree child session tests");
	});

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
				// codemode registers inactive; a child whose agent lists it gets it active.
				pi.on("session_start", () => pi.setActiveTools([...pi.getActiveTools(), "codemode"]));
				pi.registerProvider("offline", {
					api: MODEL.api,
					baseUrl: MODEL.baseUrl,
					apiKey: "offline-key",
					models: [MODEL],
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
		model: MODEL,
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

	return { requests, results: seenResults(requests.at(-1), calls.length) };
}

function assertBlockedResult(result: SeenResult | undefined, path: string, equivalent: string): void {
	assert.equal(result?.isError, true, `blocked: ${JSON.stringify(result)}`);
	assert.ok(result?.text.includes(`Blocked: ${path}`), `the result names ${path}: ${result?.text}`);
	assert.ok(result?.text.includes(equivalent), `the result names ${equivalent}: ${result?.text}`);
}

void describe("worktree child in a real Pi session", () => {
	isolateGitForSuite();

	void it("records child.json, sends the note, and blocks a write into the parent checkout", async (t) => {
		const child = await startWorktreeChild();
		const parentFile = join(child.parent, "escaped.txt");

		const { requests, results } = await runChildSession(t, child, [
			{ name: "write", args: { path: parentFile, content: "escaped\n" } },
		]);

		assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(child.records, "child.json"), "utf8"))), ["pid", "pgid"]);
		const first = JSON.stringify(requests[0]);
		assert.ok(first.includes("# Child worktree"), "the note is in the request");
		assert.ok(first.includes(child.branch), "the note names the branch");
		assert.ok(!existsSync(parentFile), "the blocked write never ran");
		assertBlockedResult(results[0], parentFile, join(child.worktree, "escaped.txt"));
	});

	void it("runs the guard matrix through Pi's real tools, codemode, and an MCP-style tool", async (t) => {
		const child = await startWorktreeChild();
		const parentApp = join(child.parent, "src", "app.ts");
		const ownApp = join(child.worktree, "src", "app.ts");
		const ownNotes = join(child.worktree, "notes.md");
		const parentEscaped = join(child.parent, "escaped.txt");
		const mainApp = join(child.main, "src", "app.ts");
		const bashProbe = join(child.worktree, "bash-ran");

		// A launched child with a parent inbox has subagent_message; nobody reads that inbox here.
		const launched = {
			PI_SUBAGENT_SESSION: join(child.outer, "child.jsonl"),
			PI_SUBAGENT_PARENT_INBOX: join(child.outer, "parent.jsonl.inbox"),
		};

		const saved = Object.entries(launched).map(([key]) => [key, process.env[key]] as const);
		Object.assign(process.env, launched);

		t.after(() => {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		});
		const mcpProbe = join(child.outer, "mcp-probe.jsonl");
		const editScript = `await tools.edit({ path: ${JSON.stringify(parentApp)}, edits: [{ oldText: "base", newText: "edited" }] });`;

		const { results } = await runChildSession(
			t,
			child,
			[
				{ name: "write", args: { path: ownNotes, content: `Mirrors ${parentApp}\n` } },
				{ name: "write", args: { path: parentEscaped, content: "escaped\n" } },
				{ name: "codemode", args: { code: editScript } },
				{ name: "bash", args: { command: `touch ${bashProbe} && cat ${mainApp}` } },
				{ name: MCP_FIXTURE_TOOL, args: { queries: [{ path: "README.md" }, { path: parentApp }] } },
				{ name: MCP_FIXTURE_TOOL, args: { queries: [{ path: "README.md" }] } },
				{ name: "subagent_message", args: { to: "parent", message: `Should I edit ${parentApp}?` } },
			],
			mcpProbe,
		);

		const [ownWrite, parentWrite, codemode, bash, mcpBlocked, mcpAllowed, message] = results;

		assert.equal(ownWrite?.isError, false, `a write in the worktree that quotes a parent path runs: ${ownWrite?.text}`);
		assert.equal(readFileSync(ownNotes, "utf8"), `Mirrors ${parentApp}\n`);

		assertBlockedResult(parentWrite, parentEscaped, join(child.worktree, "escaped.txt"));
		assert.ok(!existsSync(parentEscaped), "the blocked write never ran");

		assertBlockedResult(codemode, parentApp, ownApp);
		assert.match(
			codemode?.text ?? "",
			/Script error:[\s\S]*edit \(error\)/,
			"the script ran and its nested edit was refused",
		);
		assert.equal(readFileSync(parentApp, "utf8"), "base\n", "the nested edit never ran");

		assertBlockedResult(bash, mainApp, ownApp);
		assert.ok(!existsSync(bashProbe), "the blocked command never ran");

		assertBlockedResult(mcpBlocked, parentApp, ownApp);
		assert.equal(mcpAllowed?.isError, false, mcpAllowed?.text);
		assert.deepEqual(
			readFileSync(mcpProbe, "utf8").trim().split("\n"),
			[JSON.stringify({ queries: [{ path: "README.md" }] })],
			"only the call without a protected path ran",
		);

		// The protocol tool ran although its message names a parent path: nobody reads the parent's inbox here.
		assert.ok(!message?.text.includes("Blocked"), message?.text);
		assert.match(message?.text ?? "", /^Queued for parent: no receipt yet\./);
	});
});
