import { spawn } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { mock } from "node:test";
import { dirname, resolve as resolvePath } from "node:path";
import type { AssistantMessage, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { BeforeAgentStartEventResult, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import subagentsExtension from "../src/subagents.ts";
import {
	getSubagentBatchStopMetadata,
	isSubagentBatchBlocking,
	requestSubagentBatchStop,
	resetSubagentBatchStopRequest,
} from "../src/runtime/state.ts";
import { getArtifactProjectName } from "../src/artifact-storage.ts";
import { jobRecordsDir, writeJobRecord } from "../src/runtime/background-job-records.ts";
import { readVerifiedRunDeliveryReceipt, writeVerifiedRunManifest } from "../src/vf/run/types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	existsSync,
	extensionContext,
	it,
	join,
	mkdirSync,
	readFileSync,
	recordingUi,
	resetSubagentStateForTest,
	SubagentsExtensionHost,
	toolContext,
	writeFileSync,
} from "./support/index.ts";
import { beforeAgentStartEvent, messageEndEvent, toolCallEvent, turnStartEvent } from "./tools/extension-events.ts";
import { isolateAmbientSpawnGrant } from "./support/ambient-spawn-grant.ts";
import { rendererTheme } from "./support/theme.ts";
import { adoptionManifest, seedSettledRun } from "./support/verified-run-adoption.ts";
import { createCommittedRepository, isolateGitForSuite } from "./support/git-repository.ts";

isolateAmbientSpawnGrant();

/** A child-session header stub whose lineage the extension may stamp. */
interface ChildHeaderStub {
	parentSession?: string;
}

/** The `subagent-status` widget updates the extension recorded, in order. */
function statusWidgets(ui: { widgets: Array<{ key: string; content: unknown }> }) {
	return ui.widgets.filter((widget) => widget.key === "subagent-status");
}

/** Bounded poll: each probe follows the previous delay instead of awaiting inside a loop. */
async function until(condition: () => boolean, timeoutMs = 6000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;

	const probe = async (): Promise<boolean> => {
		if (condition()) return true;

		if (Date.now() >= deadline) return condition();

		await new Promise((resolve) => setTimeout(resolve, 50));

		return probe();
	};

	return probe();
}

function adoptionCtx(
	dir: string,
	overrides: { mode?: "print"; sessionFile?: string; ui?: ReturnType<typeof recordingUi> } = {},
) {
	const sessionManager = SessionManager.inMemory(dir);
	Object.defineProperty(sessionManager, "getSessionId", { value: () => "session-origin" });

	if (overrides.sessionFile !== undefined) {
		Object.defineProperty(sessionManager, "getSessionFile", { value: () => overrides.sessionFile });
	}

	return extensionContext({
		cwd: dir,
		hasUI: false,
		mode: overrides.mode,
		sessionManager,
		ui: overrides.ui,
	});
}

/** A version-3 run without a supervisor in `dir`'s artifact project: this version refuses to replace it. */
function seedOrphanedLegacyRun(runId: string, dir: string): void {
	const artifactRoot = join(dir, "artifacts");
	process.env.PI_ARTIFACT_PROJECT_ROOT = artifactRoot;
	const runDir = join(artifactRoot, getArtifactProjectName(dir), "vf-runs", runId);
	mkdirSync(runDir, { recursive: true });
	writeVerifiedRunManifest(runDir, { ...adoptionManifest(runId, dir), state: "running" });
}

function writeAgent(agentsDir: string, file: string, frontmatter: string, body = "Body."): void {
	writeFileSync(join(agentsDir, file), `---\n${frontmatter}\n---\n\n${body}`);
}

function makeAgentsRoot(dir: string): string {
	const agentsDir = join(dir, "agent-root", "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent-root");

	return agentsDir;
}

/** The identity of a process that has ended: its pid is listed no more. */
async function goneProcessBirth(): Promise<{ pid: number; startedAt: number }> {
	const child = spawn("/bin/bash", ["-c", "true"], { stdio: "ignore" });
	const startedAt = Date.now();

	await new Promise<void>((resolve) => child.once("exit", () => resolve()));

	return { pid: child.pid ?? 0, startedAt };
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

interface LeftoverRepository {
	repo: string;
	/** The malformed record.json a sweep lists as kept. */
	recordFile: string;
}

/** A repository whose records folder holds one malformed record, which a sweep lists as kept. */
function repositoryWithLeftover(dir: string, name: string): LeftoverRepository {
	const repo = realpathSync(createCommittedRepository(join(dir, name)));
	const folder = join(repo, ".git", "pi-subagents", "0123456789ab");
	mkdirSync(folder, { recursive: true });
	const recordFile = join(folder, "record.json");
	writeFileSync(recordFile, "{ torn");

	return { repo, recordFile };
}

/** The module specifiers of every import and re-export statement, with or without bindings; `import(` is the dynamic form. */
function staticImportSpecifiers(source: string): string[] {
	return [...source.matchAll(/^\s*(?:import|export)\b(?!\s*\()[^;]*?["']([^"']+)["']/gm)].map(
		(match) => match[1] ?? "",
	);
}

/** Every file below `root`, as absolute paths. */
function listFiles(root: string): string[] {
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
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
		delete process.env.PI_SUBAGENT_PARENT_SESSION;
		delete process.env.PI_DENY_TOOLS;
		delete process.env.PI_ARTIFACT_PROJECT_ROOT;
		delete process.env.PI_ORCHESTRATOR_MODE;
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

		void it("does not repeat the empty roster when the catalog reloads unchanged", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "reviewer.md", "name: reviewer\ndescription: Review changes");
			process.env.PI_SUBAGENT_AGENT = "hidden-child";
			process.env.PI_SUBAGENT_SPAWNABLE = "missing-agent";
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const first = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.equal(deliveredRoster(first)?.supersedes, true);

			// The reload path keeps the cached signature, so the unchanged empty
			// catalog stays silent instead of duplicating the notification.
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			const afterReload = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.equal(deliveredRoster(afterReload), null);
			// A quiet turn yields no before_agent_start result at all — not an
			// empty result object.
			assert.ok(afterReload.every((result) => result === undefined));

			// A fresh session resets the cache: the model there has seen nothing.
			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const fresh = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.equal(deliveredRoster(fresh)?.supersedes, true);

			await host.shutdownSession(ctx);
		});

		void it("announces the now-empty catalog after the last described agent loses its description", async () => {
			const dir = createTestDir();
			const agentsDir = makeAgentsRoot(dir);
			writeAgent(agentsDir, "reviewer.md", "name: reviewer\ndescription: Review changes");
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const first = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.equal(deliveredRoster(first)?.entryCount, 1);

			// The agent loses its description and the caller filter empties the
			// visible catalog: the model must be told the roster it saw is gone.
			writeAgent(agentsDir, "reviewer.md", "name: reviewer");
			process.env.PI_SUBAGENT_AGENT = "hidden-child";
			process.env.PI_SUBAGENT_SPAWNABLE = "missing-agent";
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			const second = await host.emitAndCollect(beforeAgentStartEvent("Prompt."), ctx);
			assert.equal(deliveredRoster(second)?.entryCount, 0);
			assert.equal(deliveredRoster(second)?.supersedes, true);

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

			assert.deepEqual(results, [{}, undefined], "the batch classifier's verdict, then session bash's silence");
			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			await host.shutdownSession(ctx);
		});

		void it("ignores a subagent call whose input fails the launch schema", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			const results = await host.emitAndCollect(toolCallEvent("subagent", { name: 42 }), ctx);

			assert.deepEqual(results, [{}, undefined], "the batch classifier's verdict, then session bash's silence");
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

			assert.deepEqual(results, [{}, undefined], "the batch classifier's verdict, then session bash's silence");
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
		void it("does not classify subagent_resume calls into the batch barrier", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			const results = await host.emitAndCollect(
				toolCallEvent("subagent_resume", { name: "child", task: "Task", title: "Child", agent: "worker" }),
				ctx,
			);

			assert.deepEqual(results, [{}, undefined], "the batch classifier's verdict, then session bash's silence");
			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			await host.shutdownSession(ctx);
		});
	});

	void describe("batch stop reset events", () => {
		void it("clears a requested batch stop on input, turn_start, and agent_end", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			requestSubagentBatchStop();
			const inputResults = await host.emitAndCollect({ type: "input", text: "Prompt.", source: "interactive" }, ctx);

			// Other input handlers may contribute undefined results; the
			// extension's own answer must be among them.
			const own = inputResults.find((result) => result !== undefined);
			assert.deepEqual(own, { action: "continue" });
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			requestSubagentBatchStop();
			await host.emitAndCollect(turnStartEvent(1), ctx);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			requestSubagentBatchStop();
			await host.emitAndCollect({ type: "agent_end", messages: [] }, ctx);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			await host.shutdownSession(ctx);
		});
	});

	void describe("session lifecycle wiring", () => {
		void it("stamps the parent session onto the child header at session start", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			const host = new SubagentsExtensionHost();
			const header: ChildHeaderStub = {};
			const sessionManager = SessionManager.inMemory(dir);
			Object.defineProperty(sessionManager, "getHeader", { value: () => header });
			const ctx = extensionContext({ cwd: dir, hasUI: false, sessionManager });
			subagentsExtension(host.api);

			process.env.PI_SUBAGENT_PARENT_SESSION = "/parent/p.jsonl";
			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			assert.equal(header.parentSession, "/parent/p.jsonl");

			// A blank lineage is ignored.
			process.env.PI_SUBAGENT_PARENT_SESSION = "  ";
			delete header.parentSession;
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			assert.equal(header.parentSession, undefined);

			// A header that already carries a lineage is left alone.
			process.env.PI_SUBAGENT_PARENT_SESSION = "/parent/other.jsonl";
			header.parentSession = "/parent/original.jsonl";
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			assert.equal(header.parentSession, "/parent/original.jsonl");

			// A manager without a header capability is left alone: the optional
			// getHeader lookup finds nothing and no lineage is stamped.
			const headerless = SessionManager.inMemory(dir);
			Object.defineProperty(headerless, "getHeader", { value: undefined });
			const headerlessCtx = extensionContext({ cwd: dir, hasUI: false, sessionManager: headerless });
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, headerlessCtx);

			await host.shutdownSession(ctx);
		});

		void it("defers the parent-exit teardown while a coordinator-only turn stop is active", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			const host = new SubagentsExtensionHost();
			const ctx = extensionContext({ cwd: dir, hasUI: true, sessionManager: SessionManager.inMemory(dir) });
			subagentsExtension(host.api);

			// The stop after an async batch emits session_shutdown without a
			// reason (the runtime signal for a coordinator-only stop); that
			// must not run the parent-exit teardown.
			requestSubagentBatchStop();
			const coordinatorStop: SessionShutdownEvent = { type: "session_shutdown", reason: "quit" };
			Reflect.deleteProperty(coordinatorStop, "reason");
			await host.emitAndCollect(coordinatorStop, ctx);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});
			assert.equal(statusWidgets(ctx.ui).length, 0);

			// A real shutdown tears the session down, including the status widget.
			requestSubagentBatchStop();
			await host.emitAndCollect({ type: "session_shutdown", reason: "quit" }, ctx);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});
			const widgets = statusWidgets(ctx.ui);
			assert.equal(widgets.length, 1);
			assert.equal(widgets[0]?.content, undefined);

			// An unarmed reason-less shutdown is a real teardown, not a
			// coordinator-only stop: the status widget is cleared again.
			const realStop: SessionShutdownEvent = { type: "session_shutdown", reason: "quit" };
			Reflect.deleteProperty(realStop, "reason");
			await host.emitAndCollect(realStop, ctx);
			assert.equal(statusWidgets(ctx.ui).length, 2);
		});
	});

	void describe("agent definition lookup", () => {
		void it("checks a named agent against its own definition and refuses an unknown or missing one", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works\ntools: read, +codemode");
			const tool = host.tools.get("subagent");
			assert.ok(tool, "the subagent tool must be registered");
			const ctx = toolContext({ hasUI: false, cwd: dir, sessionManager: SessionManager.inMemory(dir) });

			await assert.rejects(
				tool.execute(
					"known-agent",
					{ agent: "worker", name: "auth-scout", title: "Auth scout", task: "Look around" },
					undefined,
					undefined,
					ctx,
				),
				/mixes tool names with \+name\/-name entries/,
			);

			await assert.rejects(
				tool.execute(
					"unknown-agent",
					{ agent: "ghost", name: "auth-scout", title: "Auth scout", task: "Look around" },
					undefined,
					undefined,
					ctx,
				),
				/agent "ghost" was not found/,
			);

			await assert.rejects(
				tool.execute(
					"unnamed-agent",
					{ name: "auth-scout", title: "Auth scout", task: "Look around" },
					undefined,
					undefined,
					ctx,
				),
				/agent is required for subagent launches/,
			);

			await host.shutdownSession(ctx);
		});
	});

	void describe("message_end subagent batch policy", () => {
		void it("keeps async launches detached beside other tools before and after tool_call", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect(
				messageEndEvent(assistantMessage(call("subagent", { agent: "worker" }), call("read", {}))),
				ctx,
			);

			await host.emitAndCollect(toolCallEvent("subagent", { agent: "worker" }), ctx);
			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			await host.shutdownSession(ctx);
		});
		void it("tolerates a message_end event without a message", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);
			const event = messageEndEvent(assistantMessage());
			Reflect.deleteProperty(event, "message");

			const results = await host.emitAndCollect(event, ctx);

			assert.deepEqual(results, [undefined]);

			await host.shutdownSession(ctx);
		});
	});

	void describe("verified-run adoption wiring", () => {
		void it("delivers a settled run once and records the turn trigger", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
			const runDir = seedSettledRun("run-adopt-1", dir);
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			assert.ok(await until(() => host.sentMessages.length > 0), "the settled run was never delivered");
			const sent = host.sentMessages[0];
			assert.equal(sent?.message.customType, "subagent_result");
			// An interactive session adopts with a turn trigger so the report
			// reaches the model this turn.
			assert.equal(sent?.options?.triggerTurn, true);
			// Without a transcript to confirm against, delivery is memoized.
			assert.ok(readVerifiedRunDeliveryReceipt(runDir));

			await host.shutdownSession(ctx);
		});

		void it("delivers print-mode adoption without a turn trigger", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
			seedSettledRun("run-adopt-2", dir);
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir, { mode: "print" });
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			assert.ok(await until(() => host.sentMessages.length > 0), "the settled run was never delivered");
			// A print-mode parent has its own single prompt; adoption must not
			// trigger a second turn.
			assert.equal(host.sentMessages[0]?.options?.triggerTurn, false);

			await host.shutdownSession(ctx);
		});

		void it("does not memoize delivery the transcript has not confirmed", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
			const runDir = seedSettledRun("run-adopt-3", dir);
			const sessionFile = join(dir, "session.jsonl");
			writeFileSync(sessionFile, "");
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir, { sessionFile });
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			assert.ok(await until(() => host.sentMessages.length > 0), "the settled run was never delivered");
			// The transcript confirm poll bounds at 5s; give it time to fail.
			await new Promise((resolve) => setTimeout(resolve, 5400));
			// No deliveryId in the transcript: no receipt, so another authorized
			// session can retry the delivery.
			assert.ok(!readVerifiedRunDeliveryReceipt(runDir));

			await host.shutdownSession(ctx);
		});

		void it("shows the refused replacement of a legacy run as a warning notice, not as a message to the model", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			seedOrphanedLegacyRun("run-adopt-legacy", dir);
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			const refusal = () => ctx.ui.notifications.find((notice) => notice.message.includes("run-adopt-legacy"));
			assert.ok(await until(() => refusal() !== undefined), "the refusal notice arrives");
			assert.equal(refusal()?.type, "warning");
			assert.match(
				refusal()?.message ?? "",
				/^Cannot replace the supervisor: run run-adopt-legacy has run-record version 3/,
			);
			assert.equal(host.sentMessages.length, 0, "the model is not told");

			await host.shutdownSession(ctx);
		});

		void it("shows the legacy refusal at the next start of a session whose context was stale", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			seedOrphanedLegacyRun("run-adopt-legacy-stale", dir);
			const host = new SubagentsExtensionHost();
			subagentsExtension(host.api);

			const stale = adoptionCtx(dir, {
				ui: recordingUi({
					notify: () => {
						throw new Error("This extension ctx is stale after session replacement or reload.");
					},
				}),
			});

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, stale);

			const usable = adoptionCtx(dir);

			const refusals = () =>
				usable.ui.notifications.filter((notice) => notice.message.includes("run-adopt-legacy-stale"));

			await host.emitAndCollect({ type: "session_start", reason: "reload" }, usable);
			assert.ok(await until(() => refusals().length > 0), "the next start shows the refusal");
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, usable);
			assert.equal(refusals().length, 1, "exactly one notice once it was shown");

			await host.shutdownSession(usable);
		});
	});

	void describe("leftover worktree sweep wiring", () => {
		isolateGitForSuite();

		void it("sweeps a top-level session's repository after session_start and shows one notice", async () => {
			const dir = createTestDir();
			const { repo, recordFile } = repositoryWithLeftover(dir, "repo");
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(repo);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			assert.equal(ctx.ui.notifications.length, 0, "the sweep runs after the startup turn, not inside session_start");
			assert.ok(await until(() => ctx.ui.notifications.length > 0), "the sweep notice arrives");
			assert.equal(ctx.ui.notifications.length, 1);
			assert.equal(ctx.ui.notifications[0]?.type, "warning");
			assert.ok(ctx.ui.notifications[0]?.message.includes(recordFile), ctx.ui.notifications[0]?.message);

			await host.shutdownSession(ctx);
		});

		void it("never sweeps in a child session", async () => {
			const dir = createTestDir();
			const child = repositoryWithLeftover(dir, "child-repo");
			const top = repositoryWithLeftover(dir, "top-repo");
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const childCtx = makeCtx(child.repo);
			const topCtx = makeCtx(top.repo);

			process.env.PI_SUBAGENT_SESSION = join(dir, "child-session.jsonl");

			try {
				await host.emitAndCollect({ type: "session_start", reason: "startup" }, childCtx);
			} finally {
				delete process.env.PI_SUBAGENT_SESSION;
			}

			// A top-level sweep scheduled after the child's start ends after a child sweep would have.
			await host.emitAndCollect({ type: "session_start", reason: "startup" }, topCtx);
			assert.ok(await until(() => topCtx.ui.notifications.length > 0), "the top-level sweep notice arrives");

			assert.deepEqual(childCtx.ui.notifications, [], "the child session showed no sweep notice");
			assert.deepEqual(readdirSync(dirname(child.recordFile)), ["record.json"]);

			await host.shutdownSession(topCtx);
		});

		void it("shows an unexpected sweep failure as an error notice", async () => {
			const dir = createTestDir();
			const repo = realpathSync(createCommittedRepository(join(dir, "repo")));
			const namespace = join(repo, ".git", "pi-subagents");
			writeFileSync(namespace, "a file where the records folders belong\n");
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(repo);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			assert.ok(await until(() => ctx.ui.notifications.length > 0), "the failure notice arrives");
			assert.equal(ctx.ui.notifications[0]?.type, "error");
			assert.match(ctx.ui.notifications[0]?.message ?? "", /leftover worktree sweep .* failed: ENOTDIR/);
			assert.ok(ctx.ui.notifications[0]?.message.includes(namespace), ctx.ui.notifications[0]?.message);

			await host.shutdownSession(ctx);
		});

		void it("keeps the notice in the trace log when the session's context went stale meanwhile", async () => {
			const dir = createTestDir();
			const { repo, recordFile } = repositoryWithLeftover(dir, "repo");
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const trace = join(dir, "trace.jsonl");

			const ui = recordingUi({
				notify: () => {
					throw new Error("This extension ctx is stale after session replacement or reload.");
				},
			});

			const ctx = extensionContext({ cwd: repo, hasUI: false, sessionManager: SessionManager.inMemory(repo), ui });
			process.env.PI_SUBAGENT_TRACE_LOG = trace;

			try {
				await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

				const undelivered = (): string | undefined =>
					existsSync(trace)
						? readFileSync(trace, "utf8")
								.split("\n")
								.find((line) => line.includes('"worktree-sweep.notice-undelivered"'))
						: undefined;

				assert.ok(await until(() => undelivered() !== undefined), "the undelivered notice reaches the trace log");
				assert.ok(undelivered()?.includes(recordFile), undelivered());
				assert.ok(undelivered()?.includes("ctx is stale"), undelivered());
			} finally {
				delete process.env.PI_SUBAGENT_TRACE_LOG;
			}

			await host.shutdownSession(ctx);
		});

		void it("loads the sweep module only through a dynamic import from the leftover sweep's scheduler", () => {
			const sourceRoot = join(import.meta.dirname, "..", "src");
			const scheduler = readFileSync(join(sourceRoot, "runtime", "worktree-leftover-sweep.ts"), "utf8");
			const sweepModule = join(sourceRoot, "worktree", "sweep.ts");

			assert.ok(scheduler.includes('await import("../worktree/sweep.ts")'));
			assert.deepEqual(
				listFiles(sourceRoot).filter((file) =>
					staticImportSpecifiers(readFileSync(file, "utf8")).some((specifier) =>
						[sweepModule, sweepModule.replace(/\.ts$/, "")].includes(resolvePath(dirname(file), specifier)),
					),
				),
				[],
			);
		});

		void it("shows the background job sweep's notice on the session's screen, or on stderr when the session has no screen", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");

			process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
			const gone = await goneProcessBirth();

			const record = () =>
				writeJobRecord(jobRecordsDir(dir), {
					version: 1,
					sessionId: "s-crashed",
					jobId: "j-0001",
					command: "sleep 30",
					cwd: dir,
					logPath: join(dir, "j-0001.log"),
					job: gone,
					owner: gone,
				});

			record();

			const screen = extensionContext({
				cwd: dir,
				hasUI: true,
				ui: recordingUi({ theme: rendererTheme() }),
				sessionManager: SessionManager.inMemory(dir),
			});

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, screen);
			const sweepNotice = () => screen.ui.notifications.find((item) => item.message.startsWith("Background job "));

			assert.ok(await until(() => sweepNotice() !== undefined), "the job sweep's notice arrives");
			assert.equal(sweepNotice()?.type, "info", JSON.stringify(screen.ui.notifications));
			assert.match(
				sweepNotice()?.message ?? "",
				/^Background job j-0001 of session s-crashed has ended, and nothing it ran is left; its record is removed\. Log: /,
			);
			await host.shutdownSession(screen);

			record();
			const warnings: string[] = [];
			const warn = mock.method(console, "warn", (message: string) => warnings.push(message));
			const headless = makeCtx(dir);

			try {
				await host.emitAndCollect({ type: "session_start", reason: "startup" }, headless);
				assert.ok(await until(() => warnings.length > 0), "the notice reaches stderr");
				assert.match(warnings[0], /^\[pi-subagents\] Background job j-0001 of session s-crashed has ended/);
				assert.deepEqual(headless.ui.notifications, []);
			} finally {
				warn.mock.restore();
			}

			await host.shutdownSession(headless);
		});

		void it("loads the background job sweep only through a dynamic import from its scheduler, which session start schedules", () => {
			const sourceRoot = join(import.meta.dirname, "..", "src");
			const scheduler = readFileSync(join(sourceRoot, "runtime", "background-job-leftover-sweep.ts"), "utf8");
			const sweepModule = join(sourceRoot, "runtime", "background-job-sweep.ts");

			assert.ok(scheduler.includes('await import("./background-job-sweep.ts")'));
			assert.deepEqual(
				listFiles(sourceRoot).filter((file) =>
					staticImportSpecifiers(readFileSync(file, "utf8")).some((specifier) =>
						[sweepModule, sweepModule.replace(/\.ts$/, "")].includes(resolvePath(dirname(file), specifier)),
					),
				),
				[],
			);
			assert.ok(readFileSync(join(sourceRoot, "subagents.ts"), "utf8").includes("scheduleLeftoverJobSweep(ctx,"));
		});
	});

	void describe("orchestrator mode wiring", () => {
		void it("keeps the orchestrator prompt override on quiet turns", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			process.env.PI_ORCHESTRATOR_MODE = "1";
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			// First turn: the roster is pending, so its message and the
			// orchestrator's prompt override travel together.
			await host.emitAndCollect(beforeAgentStartEvent("delegate"), ctx);

			// Later quiet turns must still carry the orchestrator override.
			const quiet = await host.emitAndCollect(beforeAgentStartEvent("delegate again"), ctx);
			assert.ok(
				quiet.some((result) => result?.systemPrompt !== undefined && result.systemPrompt !== ""),
				"the orchestrator prompt override was dropped on a quiet turn",
			);

			await host.shutdownSession(ctx);
		});
	});
});
