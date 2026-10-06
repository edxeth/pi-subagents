import type { AssistantMessage, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { BeforeAgentStartEventResult } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import subagentsExtension from "../src/subagents.ts";
import {
	getSubagentBatchStopMetadata,
	isSubagentBatchBlocking,
	resetSubagentBatchStopRequest,
} from "../src/runtime/state.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	extensionContext,
	it,
	join,
	mkdirSync,
	resetSubagentStateForTest,
	SubagentsExtensionHost,
	writeFileSync,
} from "./support/index.ts";
import { beforeAgentStartEvent, messageEndEvent, toolCallEvent } from "./tools/extension-events.ts";
import { isolateAmbientSpawnGrant } from "./support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

function writeAgent(agentsDir: string, file: string, frontmatter: string, body = "Body."): void {
	writeFileSync(join(agentsDir, file), `---\n${frontmatter}\n---\n\n${body}`);
}

function makeAgentsRoot(dir: string): string {
	const agentsDir = join(dir, "agent-root", "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent-root");

	return agentsDir;
}

function makeCtx(dir: string) {
	return extensionContext({ cwd: dir, hasUI: false, sessionManager: SessionManager.inMemory(dir) });
}

function assistantMessage(...calls: ToolCall[]): AssistantMessage {
	return {
		role: "assistant",
		content: calls,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: EMPTY_USAGE,
		stopReason: "toolUse",
		timestamp: 0,
	};
}

function call(name: string, args: ToolCall["arguments"] = {}): ToolCall {
	return { type: "toolCall", id: `id-${name}`, name, arguments: args };
}

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The first custom roster message in the collected before_agent_start results, if any. */
function deliveredRoster(results: Array<BeforeAgentStartEventResult | undefined>): {
	supersedes?: true;
	entryCount: number;
} | null {
	for (const result of results) {
		const message = result?.message;

		if (message && "customType" in message && message.customType === "subagent_roster") {
			const details: object = message.details ?? {};
			const entryCount = "entries" in details && Array.isArray(details.entries) ? details.entries.length : 0;
			const supersedes = "supersedes" in details && details.supersedes === true ? true : undefined;

			return { supersedes, entryCount };
		}
	}

	return null;
}

/** Registers the real extension with a single worker agent whose frontmatter the caller controls. */
function makeHostWithAgent(dir: string, frontmatter: string): SubagentsExtensionHost {
	writeAgent(makeAgentsRoot(dir), "worker.md", frontmatter);
	const host = new SubagentsExtensionHost();

	subagentsExtension(host.api);

	return host;
}

void describe("subagents extension wiring", () => {
	afterEach(() => {
		resetSubagentStateForTest();
		resetSubagentBatchStopRequest();
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_SUBAGENT_AGENT;
		delete process.env.PI_SUBAGENT_SPAWNABLE;
		delete process.env.PI_DENY_TOOLS;
	});

	void describe("ambient roster", () => {
		void it("delivers a startup roster once, then suppresses the unchanged signature", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "reviewer.md", "name: reviewer\ndescription: Review changes");
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			const first = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.ok(deliveredRoster(first));
			assert.equal(deliveredRoster(first)?.entryCount, 1);
			assert.equal(deliveredRoster(first)?.supersedes, undefined);

			const second = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.equal(deliveredRoster(second), null);

			await host.shutdownSession(ctx);
		});

		void it("marks a changed catalog as superseding when the session reloads", async () => {
			const dir = createTestDir();
			const agentsDir = makeAgentsRoot(dir);
			writeAgent(agentsDir, "reviewer.md", "name: reviewer\ndescription: Review changes");
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const first = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.equal(deliveredRoster(first)?.supersedes, undefined);

			writeAgent(agentsDir, "scout.md", "name: scout\ndescription: Explore the codebase");
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			const second = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.equal(deliveredRoster(second)?.entryCount, 2);
			assert.equal(deliveredRoster(second)?.supersedes, true);

			await host.shutdownSession(ctx);
		});

		void it("suppresses an unchanged catalog on reload instead of repeating it", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "reviewer.md", "name: reviewer\ndescription: Review changes");
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			const afterReload = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);

			assert.equal(deliveredRoster(afterReload), null);

			await host.shutdownSession(ctx);
		});

		void it("stays silent on a fresh session when every entry is filtered out and none is described", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "quiet.md", "name: quiet");
			process.env.PI_SUBAGENT_AGENT = "hidden-child";
			process.env.PI_SUBAGENT_SPAWNABLE = "missing-agent";
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const results = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);

			assert.equal(deliveredRoster(results), null);

			await host.shutdownSession(ctx);
		});

		void it("announces a superseding roster when described agents all filter out", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "reviewer.md", "name: reviewer\ndescription: Review changes");
			process.env.PI_SUBAGENT_AGENT = "hidden-child";
			process.env.PI_SUBAGENT_SPAWNABLE = "missing-agent";
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const results = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			const roster = deliveredRoster(results);

			assert.ok(roster);
			assert.equal(roster.entryCount, 0);
			assert.equal(roster.supersedes, true);

			await host.shutdownSession(ctx);
		});

		void it("skips roster bookkeeping entirely when the subagent tool is denied", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "reviewer.md", "name: reviewer\ndescription: Review changes");
			process.env.PI_DENY_TOOLS = "subagent";
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const results = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);

			assert.equal(deliveredRoster(results), null);
			assert.ok(host.tools.get("subagent") === undefined);

			await host.shutdownSession(ctx);
		});
	});

	void describe("tool_call batch classification", () => {
		void it("ignores calls to other tools", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			const results = await host.emitAndCollect(toolCallEvent("read", { path: "a.ts" }), ctx);

			assert.deepEqual(results, [{}]);
			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			await host.shutdownSession(ctx);
		});

		void it("ignores a subagent call whose input fails the launch schema", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			const results = await host.emitAndCollect(toolCallEvent("subagent", { name: 42 }), ctx);

			assert.deepEqual(results, [{}]);
			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			await host.shutdownSession(ctx);
		});

		void it("leaves batch state untouched when the call names no agent", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			const results = await host.emitAndCollect(
				toolCallEvent("subagent", { name: "child", task: "Task", title: "Child" }),
				ctx,
			);

			assert.deepEqual(results, [{}]);
			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			await host.shutdownSession(ctx);
		});

		void it("marks the batch blocking when a sync agent is called", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works\nasync: false");
			const ctx = makeCtx(dir);

			await host.emitAndCollect(
				toolCallEvent("subagent", { name: "child", task: "Task", title: "Child", agent: "worker" }),
				ctx,
			);

			assert.equal(isSubagentBatchBlocking(), true);

			await host.shutdownSession(ctx);
		});

		void it("requests the batch stop when an async agent is called", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			await host.emitAndCollect(
				toolCallEvent("subagent", { name: "child", task: "Task", title: "Child", agent: "worker" }),
				ctx,
			);

			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), { terminate: true });

			await host.shutdownSession(ctx);
		});
	});

	void describe("message_end mixed-batch barrier", () => {
		void it("marks a mixed async batch blocking before any tool runs", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect(
				messageEndEvent(assistantMessage(call("subagent", { agent: "worker" }), call("read", {}))),
				ctx,
			);

			assert.equal(isSubagentBatchBlocking(), true);

			await host.shutdownSession(ctx);
		});
	});
});
