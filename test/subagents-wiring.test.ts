import { spawn } from "node:child_process";
import { appendFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import type { AssistantMessage, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import subagentsExtension from "../src/subagents.ts";
import {
	getSubagentBatchStopMetadata,
	isSubagentBatchBlocking,
	requestSubagentBatchStop,
	resetSubagentBatchStopRequest,
} from "../src/child-run/coordinator-turn-stop.ts";
import { getProjectName } from "../src/cache-paths.ts";
import { jobRecordsDir, writeJobRecord } from "../src/jobs/background-job-records.ts";
import { launchJobLog } from "../src/jobs/log/job-log-folders.ts";
import { readVerifiedRunDeliveryReceipt } from "../src/vf/run/run-leases.ts";
import { verifiedRunFilePaths, writeVerifiedRunManifest } from "../src/vf/run/types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	mkdirSync,
	readFileSync,
	waitUntil,
	writeFileSync,
} from "./support/index.ts";
import { extensionContext, recordingUi, toolContext } from "./support/extension-context.ts";
import { SubagentsExtensionHost } from "./support/subagents-extension-host.ts";
import {
	beforeAgentStartEvent,
	legacyBeforeAgentStartEvent,
	messageEndEvent,
	toolCallEvent,
	turnStartEvent,
} from "./support/extension-events.ts";
import { isolateAmbientSpawnGrant } from "./support/ambient-spawn-grant.ts";
import { rendererTheme } from "./support/theme.ts";
import { ADOPTION_SESSION_ID, adoptionManifest, seedSettledRun } from "./support/verified-run-adoption.ts";
import { createCommittedRepository, isolateGitForSuite } from "./support/git-repository.ts";
import { resetSubagentState } from "./support/running-subagents.ts";

isolateAmbientSpawnGrant();

function statusWidgets(ui: { widgets: Array<{ key: string; content: unknown }> }) {
	return ui.widgets.filter((widget) => widget.key === "subagent-status");
}

const UNTIL_MS = 6000;

const DELIVERY_CONFIRMATION_MS = 15_000;

function adoptionCtx(
	dir: string,
	overrides: { mode?: "print"; hasUI?: boolean; persisted?: boolean; ui?: ReturnType<typeof recordingUi> } = {},
) {
	const sessionManager = overrides.persisted
		? SessionManager.create(dir, join(dir, "sessions"), { id: ADOPTION_SESSION_ID })
		: SessionManager.inMemory(dir, { id: ADOPTION_SESSION_ID });

	return extensionContext({
		cwd: dir,
		hasUI: overrides.hasUI ?? false,
		mode: overrides.mode,
		sessionManager,
		ui: overrides.ui ?? (overrides.hasUI ? recordingUi({ theme: rendererTheme() }) : undefined),
	});
}

function seedOrphanedLegacyRun(runId: string, dir: string) {
	const artifactRoot = join(dir, "artifacts");
	process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;
	const runDir = join(artifactRoot, "projects", getProjectName(dir), "verified-runs", runId);
	mkdirSync(runDir, { recursive: true });
	writeVerifiedRunManifest(runDir, { ...adoptionManifest(runId, dir), state: "running" });
}

function writeAgent(agentsDir: string, file: string, frontmatter: string, body = "Body.") {
	writeFileSync(join(agentsDir, file), `---\n${frontmatter}\n---\n\n${body}`);
}

function makeAgentsRoot(dir: string) {
	const agentsDir = join(dir, "agent-root", "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent-root");

	return agentsDir;
}

async function goneProcessBirth() {
	const child = spawn("/bin/bash", ["-c", "true"], { stdio: "ignore" });
	const startedAt = Date.now();

	await new Promise<void>((resolve) => child.once("exit", () => resolve()));

	return { pid: child.pid ?? 0, startedAt };
}

function makeCtx(dir: string) {
	return extensionContext({ cwd: dir, hasUI: false, sessionManager: SessionManager.inMemory(dir) });
}

function assistantMessage(...calls: ToolCall[]) {
	return {
		role: "assistant",
		content: calls,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: EMPTY_USAGE,
		stopReason: "toolUse",
		timestamp: 0,
	} satisfies AssistantMessage;
}

function call(name: string, args: ToolCall["arguments"] = {}) {
	return { type: "toolCall", id: `id-${name}`, name, arguments: args } satisfies ToolCall;
}

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function repositoryWithLeftover(dir: string, name: string) {
	const repo = realpathSync(createCommittedRepository(join(dir, name)));
	const folder = join(repo, ".git", "pi-subagents", "0123456789ab");
	mkdirSync(folder, { recursive: true });
	const recordFile = join(folder, "record.json");
	writeFileSync(recordFile, "{ torn");

	return { repo, recordFile };
}

function staticImportSpecifiers(source: string) {
	return [...source.matchAll(/^\s*(?:import|export)\b(?!\s*\()[^;]*?["']([^"']+)["']/gm)].map(
		(match) => match[1] ?? "",
	);
}

function listSourceFiles(root: string) {
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && !entry.parentPath.split("/").includes("test"))
		.map((entry) => join(entry.parentPath, entry.name));
}

function makeHostWithAgent(dir: string, frontmatter: string, options: Parameters<typeof subagentsExtension>[1] = {}) {
	writeAgent(makeAgentsRoot(dir), "worker.md", frontmatter);
	const host = new SubagentsExtensionHost();

	subagentsExtension(host.api, options);

	return host;
}

void describe("subagents extension wiring", () => {
	afterEach(() => {
		resetSubagentState();
		resetSubagentBatchStopRequest();
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_SUBAGENT_AGENT;
		delete process.env.PI_SUBAGENT_SPAWNABLE;
		delete process.env.PI_SUBAGENT_PARENT_SESSION;
		delete process.env.PI_DENY_TOOLS;
		delete process.env.PI_SUBAGENT_CACHE_DIR;
		delete process.env.PI_ORCHESTRATOR_MODE;
	});

	void describe("ambient roster", () => {
		void it("sets no section on a fresh session when every entry is filtered out and none is described", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "quiet.md", "name: quiet");
			process.env.PI_SUBAGENT_AGENT = "hidden-child";
			process.env.PI_SUBAGENT_SPAWNABLE = "missing-agent";
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const event = beforeAgentStartEvent("Prompt.");
			const results = await host.emitAndCollect(event, ctx);

			assert.equal(event.systemPromptOptions.sections.subagents, undefined);
			assert.ok(results.every((result) => result === undefined));

			await host.shutdownSession(ctx);
		});

		void it("removes the section once the last described agent loses its description", async () => {
			const dir = createTestDir();
			const agentsDir = makeAgentsRoot(dir);
			writeAgent(agentsDir, "reviewer.md", "name: reviewer\ndescription: Review changes");
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);
			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			const first = beforeAgentStartEvent("Prompt.");
			await host.emitAndCollect(first, ctx);
			assert.match(first.systemPromptOptions.sections.subagents ?? "", /`reviewer`: Review changes/);

			writeAgent(agentsDir, "reviewer.md", "name: reviewer");
			const second = beforeAgentStartEvent("Prompt.");
			second.systemPromptOptions.sections.subagents = first.systemPromptOptions.sections.subagents ?? "";
			await host.emitAndCollect(second, ctx);
			assert.equal(second.systemPromptOptions.sections.subagents, undefined);

			await host.shutdownSession(ctx);
		});

		void it("sets no section when the subagent tool is denied", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "reviewer.md", "name: reviewer\ndescription: Review changes");
			process.env.PI_DENY_TOOLS = "subagent";
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const event = beforeAgentStartEvent("Prompt.");
			const results = await host.emitAndCollect(event, ctx);

			assert.equal(event.systemPromptOptions.sections.subagents, undefined);
			assert.ok(results.every((result) => result === undefined));
			assert.ok(host.tools.get("subagent") === undefined);

			await host.shutdownSession(ctx);
		});

		void it("appends the list to each run's prompt on a Pi without prompt sections (before 0.86)", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "reviewer.md", "name: reviewer\ndescription: Review changes");
			const host = new SubagentsExtensionHost();
			const ctx = makeCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const results = await host.emitAndCollect(legacyBeforeAgentStartEvent("Base prompt."), ctx);

			const prompts = results.flatMap((result) => (result?.systemPrompt ? [result.systemPrompt] : []));
			assert.equal(prompts.length, 1);
			assert.match(
				prompts[0] ?? "",
				/^Base prompt\.\n\n<subagents>\n[\s\S]*`reviewer`: Review changes[\s\S]*<\/subagents>\n\n<subagent_messages>\n[\s\S]*<\/subagent_messages>$/,
			);

			await host.shutdownSession(ctx);
		});
	});

	void describe("tool_call batch classification", () => {
		void it("ignores calls to other tools", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			const results = await host.emitAndCollect(toolCallEvent("read", { path: "a.ts" }), ctx);

			assert.ok(!results.some((result) => result?.block === true), "the call must not be blocked");
			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

			await host.shutdownSession(ctx);
		});

		void it("ignores a subagent call whose input fails the launch schema", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			const results = await host.emitAndCollect(toolCallEvent("subagent", { name: 42 }), ctx);

			assert.ok(!results.some((result) => result?.block === true), "the call must not be blocked");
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

			assert.ok(!results.some((result) => result?.block === true), "the call must not be blocked");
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

		void it("leaves a batch to the message-end classifier, also when it shares a sync agent at the top level", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works\nasync: false");
			const ctx = makeCtx(dir);

			await host.emitAndCollect(
				toolCallEvent("subagent", {
					agent: "worker",
					task: "Task",
					children: [{ name: "child-one", title: "Child" }],
				}),
				ctx,
			);

			assert.equal(isSubagentBatchBlocking(), false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});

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
		void it("warns at a top-level session start about an invalid operator spawn width", async () => {
			const dir = createTestDir();
			const warnings: string[] = [];

			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works", {
				warn: (message) => warnings.push(message),
			});

			const widthWarnings = () => warnings.filter((message) => message.includes("PI_SUBAGENT_MAX_SPAWN_WIDTH"));

			const ctx = makeCtx(dir);

			process.env.PI_SUBAGENT_MAX_SPAWN_WIDTH = "0";
			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			assert.equal(widthWarnings().length, 1, warnings.join("\n"));
			assert.match(widthWarnings()[0] ?? "", /from 1 to 256 \(got "0"\)/);

			process.env.PI_SUBAGENT_AGENT = "worker";
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			assert.equal(widthWarnings().length, 1, "a child session ignores the operator variable");

			await host.shutdownSession(ctx);
		});

		void it("stamps the parent session onto the child header at session start", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			const host = new SubagentsExtensionHost();
			const sessionManager = SessionManager.inMemory(dir);
			const header = sessionManager.getHeader();
			assert.ok(header, "an in-memory session has a header");
			const ctx = extensionContext({ cwd: dir, hasUI: false, sessionManager });
			subagentsExtension(host.api);

			process.env.PI_SUBAGENT_PARENT_SESSION = "/parent/p.jsonl";
			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			assert.equal(header.parentSession, "/parent/p.jsonl");

			process.env.PI_SUBAGENT_PARENT_SESSION = "  ";
			delete header.parentSession;
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			assert.equal(header.parentSession, undefined);

			process.env.PI_SUBAGENT_PARENT_SESSION = "/parent/other.jsonl";
			header.parentSession = "/parent/original.jsonl";
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			assert.equal(header.parentSession, "/parent/original.jsonl");

			await host.shutdownSession(ctx);
		});

		void it("removes the session's job log folder when the session ends, never on /reload", async () => {
			const dir = createTestDir();
			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works");
			const ctx = makeCtx(dir);

			process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			const folder = launchJobLog().folder;

			const log = join(folder, "j-0001.log");

			writeFileSync(log, "kept across the reload\n");
			await host.shutdownSession(ctx, "reload");
			assert.ok(existsSync(log), "a /reload keeps the session's job logs");
			await host.emitAndCollect({ type: "session_start", reason: "reload" }, ctx);
			assert.equal(launchJobLog().folder, folder, "the reloaded session keeps its folder");
			await host.shutdownSession(ctx, "quit");
			assert.equal(existsSync(folder), false, "the ended session's folder is gone");
		});

		void it("defers the parent-exit teardown while a coordinator-only turn stop is active", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			const host = new SubagentsExtensionHost();
			const ctx = extensionContext({ cwd: dir, hasUI: true, sessionManager: SessionManager.inMemory(dir) });
			subagentsExtension(host.api);

			requestSubagentBatchStop();
			const coordinatorStop: SessionShutdownEvent = { type: "session_shutdown", reason: "quit" };
			Reflect.deleteProperty(coordinatorStop, "reason");
			await host.emitAndCollect(coordinatorStop, ctx);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});
			assert.equal(statusWidgets(ctx.ui).length, 0);

			requestSubagentBatchStop();
			await host.emitAndCollect({ type: "session_shutdown", reason: "quit" }, ctx);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});
			const widgets = statusWidgets(ctx.ui);
			assert.equal(widgets.length, 1);
			assert.equal(widgets[0]?.content, undefined);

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

			assert.deepEqual(
				results,
				[undefined, undefined, undefined],
				"the parent receiver's and the own-job alerts' message_end handlers tolerate it too",
			);

			await host.shutdownSession(ctx);
		});
	});

	void describe("verified-run adoption wiring", () => {
		void it("delivers a settled run once and records the turn trigger", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
			const runDir = seedSettledRun("run-adopt-1", dir);
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir);
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			await waitUntil(() => host.sentMessages.length > 0, "the settled run was never delivered", UNTIL_MS);
			const sent = host.sentMessages[0];
			assert.equal(sent?.message.customType, "subagent_result");
			assert.equal(sent?.options?.triggerTurn, true);
			assert.ok(readVerifiedRunDeliveryReceipt(runDir));

			await host.shutdownSession(ctx);
		});

		void it("delivers print-mode adoption without a turn trigger", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
			seedSettledRun("run-adopt-2", dir);
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir, { mode: "print" });
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			await waitUntil(() => host.sentMessages.length > 0, "the settled run was never delivered", UNTIL_MS);
			assert.equal(host.sentMessages[0]?.options?.triggerTurn, false);

			await host.shutdownSession(ctx);
		});

		void it("does not memoize delivery the transcript has not confirmed", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
			const runDir = seedSettledRun("run-adopt-3", dir);
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir, { persisted: true });
			subagentsExtension(host.api);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			await waitUntil(() => host.sentMessages.length > 0, "the settled run was never delivered", UNTIL_MS);
			await waitUntil(
				() => !existsSync(verifiedRunFilePaths(runDir).deliveryLease),
				"the unconfirmed delivery's lease release",
				DELIVERY_CONFIRMATION_MS,
			);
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
			await waitUntil(() => refusal() !== undefined, "the refusal notice arrives", UNTIL_MS);
			assert.equal(refusal()?.type, "warning");
			assert.match(
				refusal()?.message ?? "",
				/^Cannot replace the supervisor: run run-adopt-legacy has run-record version 3/,
			);
			assert.equal(host.sentMessages.length, 0, "the model is not told");

			await host.shutdownSession(ctx);
		});

		void it("warns on the console when adoption fails in a session without a UI", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			const projectArtifacts = join(dir, "artifacts", "projects", getProjectName(dir));
			process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
			mkdirSync(projectArtifacts, { recursive: true });
			writeFileSync(join(projectArtifacts, "verified-runs"), "not a directory");
			const warnings: string[] = [];
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir, { mode: "print" });
			subagentsExtension(host.api, { warn: (message) => warnings.push(message) });

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			const failure = () => warnings.find((message) => message.includes("Could not adopt verified runs"));
			await waitUntil(() => failure() !== undefined, "the adoption failure warning", UNTIL_MS);
			assert.match(failure() ?? "", /^\[pi-subagents\] Could not adopt verified runs in .+: ENOTDIR/);

			await host.shutdownSession(ctx);
		});

		void it("shows an adoption failure as a warning notice in a session with a UI", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			const projectArtifacts = join(dir, "artifacts", "projects", getProjectName(dir));
			process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
			mkdirSync(projectArtifacts, { recursive: true });
			writeFileSync(join(projectArtifacts, "verified-runs"), "not a directory");
			const host = new SubagentsExtensionHost();
			const ctx = adoptionCtx(dir, { hasUI: true });
			subagentsExtension(host.api, { warn: () => {} });

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

			const failure = () =>
				ctx.ui.notifications.find((notice) => notice.message.includes("Could not adopt verified runs"));

			await waitUntil(() => failure() !== undefined, "the adoption failure notice", UNTIL_MS);
			assert.equal(failure()?.type, "warning");
			assert.match(failure()?.message ?? "", /ENOTDIR/);

			await host.shutdownSession(ctx);
		});

		void it("reports an adoption failure that arrives after the session context went stale", async () => {
			const dir = createTestDir();
			writeAgent(makeAgentsRoot(dir), "worker.md", "name: worker\ndescription: Works");
			process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
			seedSettledRun("a-run", dir);
			mkdirSync(verifiedRunFilePaths(seedSettledRun("b-run", dir)).deliveryLease);
			let stale = false;

			const whileLive = () => {
				if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
			};

			const sessionManager = SessionManager.create(dir, join(dir, "sessions"), { id: ADOPTION_SESSION_ID });

			const ctx = extensionContext({
				hasUI: true,
				sessionManager,
				liveCwd: () => {
					whileLive();

					return dir;
				},
				ui: recordingUi({ notify: whileLive, theme: rendererTheme() }),
			});

			const warnings: string[] = [];
			const host = new SubagentsExtensionHost();
			subagentsExtension(host.api, { warn: (message) => warnings.push(message) });

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
			await waitUntil(() => host.sentMessages.length > 0, "the first run's delivery", UNTIL_MS);
			stale = true;
			const sessionFile = sessionManager.getSessionFile() ?? "";
			mkdirSync(dirname(sessionFile), { recursive: true });
			appendFileSync(sessionFile, "a-run-g1\n");

			const failure = () => warnings.find((message) => message.includes("Could not adopt verified runs"));
			await waitUntil(() => failure() !== undefined, "the late adoption failure warning", DELIVERY_CONFIRMATION_MS);
			assert.ok(failure()?.startsWith(`[pi-subagents] Could not adopt verified runs in ${dir}: `), failure());
			assert.match(failure() ?? "", /EISDIR/);

			stale = false;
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
			await waitUntil(() => refusals().length > 0, "the next start shows the refusal", UNTIL_MS);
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
			await waitUntil(() => ctx.ui.notifications.length > 0, "the sweep notice arrives", UNTIL_MS);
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

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, topCtx);
			await waitUntil(() => topCtx.ui.notifications.length > 0, "the top-level sweep notice arrives", UNTIL_MS);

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

			await waitUntil(() => ctx.ui.notifications.length > 0, "the failure notice arrives", UNTIL_MS);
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

				const undelivered = () =>
					existsSync(trace)
						? readFileSync(trace, "utf8")
								.split("\n")
								.find((line) => line.includes('"worktree-sweep.notice-undelivered"'))
						: undefined;

				await waitUntil(() => undelivered() !== undefined, "the undelivered notice reaches the trace log", UNTIL_MS);
				assert.ok(undelivered()?.includes(recordFile), undelivered());
				assert.ok(undelivered()?.includes("ctx is stale"), undelivered());
			} finally {
				delete process.env.PI_SUBAGENT_TRACE_LOG;
			}

			await host.shutdownSession(ctx);
		});

		void it("keeps the worktree sweep module out of every static import below src", () => {
			const sourceRoot = join(import.meta.dirname, "..", "src");
			const sweepModule = join(sourceRoot, "worktree", "lifecycle", "sweep.ts");

			assert.deepEqual(
				listSourceFiles(sourceRoot).filter((file) =>
					staticImportSpecifiers(readFileSync(file, "utf8")).some((specifier) =>
						[sweepModule, sweepModule.replace(/\.ts$/, "")].includes(resolvePath(dirname(file), specifier)),
					),
				),
				[],
			);
		});

		void it("shows the background job sweep's notice on the session's screen, or on stderr when the session has no screen", async () => {
			const dir = createTestDir();
			const warnings: string[] = [];

			const host = makeHostWithAgent(dir, "name: worker\ndescription: Works", {
				warn: (message) => warnings.push(message),
			});

			process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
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
			const sweepNotice = () => screen.ui.notifications.find((item) => item.message.includes("j-0001"));

			await waitUntil(() => sweepNotice() !== undefined, "the job sweep's notice arrives", UNTIL_MS);
			assert.equal(sweepNotice()?.type, "info", JSON.stringify(screen.ui.notifications));
			await host.shutdownSession(screen);

			record();
			const headless = makeCtx(dir);

			await host.emitAndCollect({ type: "session_start", reason: "startup" }, headless);
			await waitUntil(() => warnings.length > 0, "the notice reaches stderr", UNTIL_MS);
			assert.ok(warnings[0].startsWith("[pi-subagents] "), warnings[0]);
			assert.ok(warnings[0].includes("j-0001"), warnings[0]);
			assert.deepEqual(headless.ui.notifications, []);

			await host.shutdownSession(headless);
		});

		void it("keeps the background job sweep module out of every static import below src", () => {
			const sourceRoot = join(import.meta.dirname, "..", "src");
			const sweepModule = join(sourceRoot, "jobs", "background-job-sweep.ts");

			assert.deepEqual(
				listSourceFiles(sourceRoot).filter((file) =>
					staticImportSpecifiers(readFileSync(file, "utf8")).some((specifier) =>
						[sweepModule, sweepModule.replace(/\.ts$/, "")].includes(resolvePath(dirname(file), specifier)),
					),
				),
				[],
			);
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

			await host.emitAndCollect(beforeAgentStartEvent("delegate"), ctx);

			const quiet = await host.emitAndCollect(beforeAgentStartEvent("delegate again"), ctx);
			assert.ok(
				quiet.some((result) => result?.systemPrompt !== undefined && result.systemPrompt !== ""),
				"the orchestrator prompt override was dropped on a quiet turn",
			);

			await host.shutdownSession(ctx);
		});
	});
});
