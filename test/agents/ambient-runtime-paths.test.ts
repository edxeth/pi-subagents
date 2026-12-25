import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	MODEL_CHANGE,
	mkdirSync,
	readFileSync,
	resolveSubagentCwdForTest,
	SESSION_HEADER,
	writeFileSync,
} from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { getSessionCacheDir, subagentsExtension } from "../support/project.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";
import { isolateAmbientSpawnGrant, withoutAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import {
	buildSubagentSessionTitle,
	getSubagentDisplayTitle,
	getTerminalAssistantSummary,
	shouldReapStableTerminalSummary,
} from "../../src/agents/titles.ts";
import { enforceAgentFrontmatter, getSubagentAgentRequirementError } from "../../src/launch/policy.ts";
import { getSubagentNameError } from "../../src/launch/tool/subagent-tools.ts";
import { resetSubagentState } from "../support/running-subagents.ts";
import { resolveEffectiveSessionMode } from "../../src/session/session-files.ts";
import { resolveSubagentRuntimePaths } from "../../src/launch/process/runtime-paths.ts";
import { seedChildSession } from "../support/child-session-records.ts";
import { writeSystemPromptArtifact } from "../../src/launch/prompt-artifacts.ts";
import type { SubagentParamsInput } from "../../src/types.ts";

function launchedBlocking(
	input: Pick<SubagentParamsInput, "async" | "blocking">,
	agentDefs: Parameters<typeof enforceAgentFrontmatter>[1],
) {
	return enforceAgentFrontmatter({ name: "child", title: "Child", task: "Task", agent: "tester", ...input }, agentDefs)
		.blocking;
}

isolateAmbientSpawnGrant();

function startRecordedSubagentsExtension() {
	const host = new SubagentsExtensionHost();
	subagentsExtension(host.api);

	return host;
}

void describe("ambient agents and runtime paths", () => {
	afterEach(() => {
		resetSubagentState();
	});

	void it("skips startup catalog injection for child or denied-spawning sessions", async () => {
		const dir = createTestDir();
		const prevDenied = process.env.PI_DENY_TOOLS;
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes for regressions\n---\n\nReviewer body.`,
		);

		try {
			const child = startRecordedSubagentsExtension();
			child.emit(
				{ type: "session_start", reason: "startup" },
				extensionContext({
					cwd: dir,
					hasUI: false,
					sessionManager: SessionManager.inMemory(dir, { parentSession: "/tmp/root.jsonl" }),
				}),
			);
			assert.equal(child.sentMessages.length, 0);
			await child.shutdownSession(extensionContext({ cwd: dir, hasUI: false }));

			process.env.PI_DENY_TOOLS = "subagent";
			const denied = startRecordedSubagentsExtension();
			denied.emit(
				{ type: "session_start", reason: "startup" },
				extensionContext({
					cwd: dir,
					hasUI: false,
					sessionManager: SessionManager.inMemory(dir),
				}),
			);
			assert.equal(denied.sentMessages.length, 0);
			await denied.shutdownSession(extensionContext({ cwd: dir, hasUI: false }));
		} finally {
			if (prevDenied == null) delete process.env.PI_DENY_TOOLS;
			else process.env.PI_DENY_TOOLS = prevDenied;
		}
	});

	void it("rejects missing or unknown named agents", () => {
		const missing = getSubagentAgentRequirementError({ name: "No agent", task: "Work" }, null);
		assert.equal(missing?.details.error, "agent_required");

		const unknown = getSubagentAgentRequirementError({ name: "Unknown", task: "Work", agent: "does-not-exist" }, null);

		assert.equal(unknown?.details.error, "agent_not_found");
		assert.equal(unknown?.details.agent, "does-not-exist");
	});

	void it("derives session mode from agent frontmatter alone", () => {
		const defs = {
			path: "/tmp/reviewer.md",
			mode: "interactive" as const,
			async: true,
			sessionMode: "lineage-only" as const,
		};

		assert.equal(resolveEffectiveSessionMode({ agent: "reviewer" }, defs), "lineage-only");
		assert.equal(resolveEffectiveSessionMode({ agent: "reviewer" }, { ...defs, sessionMode: "fork" as const }), "fork");
		assert.equal(
			resolveEffectiveSessionMode({ agent: "reviewer" }, { path: "/tmp/reviewer.md", mode: "interactive" as const }),
			"lineage-only",
		);
	});

	void it("ignores launch-time async/blocking; only agent frontmatter async controls sync policy", () => {
		assert.equal(launchedBlocking({ async: false }, { async: true }), false);
		assert.equal(launchedBlocking({ async: true }, { async: false }), true);
		assert.equal(launchedBlocking({ async: false }, null), false);
		assert.equal(launchedBlocking({}, { async: false }), true);
		assert.equal(launchedBlocking({}, { async: true }), false);
		assert.equal(launchedBlocking({}, null), false);
		assert.equal(launchedBlocking({ blocking: true }, { async: true }), false);
		assert.equal(launchedBlocking({ blocking: false }, { async: false }), true);
		assert.equal(launchedBlocking({ blocking: true }, {}), false);
	});

	void it("ignores named-agent duplicate fields before session checks", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\nmode: interactive\nasync: true\n---\n\nReviewer body.`,
		);

		const host = new SubagentsExtensionHost();
		subagentsExtension(host.api);
		const prevCwd = process.cwd();

		try {
			process.chdir(dir);
			const tool = host.tools.get("subagent");
			assert.ok(tool);

			await assert.rejects(
				() =>
					withoutAmbientSpawnGrant(() =>
						tool.execute(
							"call-1",
							{
								name: "worker-reviewer",
								task: "check",
								title: "Review worker package",
								agent: "reviewer",
								background: true,
								cwd: "packages/worker",
							},
							undefined,
							undefined,
							toolContext({ cwd: dir, hasUI: false, sessionManager: SessionManager.inMemory() }),
						),
					),
				{
					message:
						"Cannot launch lineage-only subagent: no parent session file. " +
						"Use session-mode: standalone in the agent frontmatter, " +
						"or start pi with a persistent session (--session or --session-dir).",
				},
			);

			await host.shutdownSession(extensionContext({ cwd: dir, hasUI: false }));
		} finally {
			process.chdir(prevCwd);
		}
	});

	void it("resolves relative cwd values against the provided base", () => {
		assert.equal(
			resolveSubagentCwdForTest("roles/tester", "/tmp/custom-agent-root"),
			"/tmp/custom-agent-root/roles/tester",
		);
		assert.equal(resolveSubagentCwdForTest("/tmp/already-absolute", "/tmp/base"), "/tmp/already-absolute");
	});

	void it("falls back to the global agent dir for child sessions when no local config exists", () => {
		const dir = createTestDir();
		const globalAgentDir = join(dir, "global-agent");
		mkdirSync(globalAgentDir, { recursive: true });
		const original = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = globalAgentDir;

		try {
			const parentSessionDir = join(dir, "parent-sessions");
			const paths = resolveSubagentRuntimePaths({ cwd: "missing-child" }, null, dir, parentSessionDir);
			assert.equal(paths.localAgentConfigDir, null);
			assert.equal(paths.effectiveAgentConfigDir, globalAgentDir);
			assert.equal(paths.targetCwdForSession, join(dir, "missing-child"));
			assert.equal(paths.sessionDir, parentSessionDir);
		} finally {
			if (original == null) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = original;
		}
	});

	void it("writes system prompts to artifact files for CLI-safe routing", () => {
		const dir = createTestDir();
		const sessionId = "session-123";
		const systemPrompt = `You are a specialist.\n\nQuotes: ' " $HOME`;

		const artifactPath = writeSystemPromptArtifact("Spec Agent", systemPrompt, {
			cwd: dir,
			sessionManager: { getSessionId: () => sessionId },
		});

		assert.equal(readFileSync(artifactPath, "utf8"), systemPrompt);
		assert.ok(artifactPath.startsWith(join(getSessionCacheDir(dir, sessionId), "prompts", "spec-agent-sysprompt-")));
		assert.match(artifactPath, /\.md$/);
	});

	void it("detects terminal assistant summaries only after final non-tool-use output", () => {
		assert.equal(
			getTerminalAssistantSummary([
				{
					type: "message",
					message: {
						role: "assistant",
						stopReason: "stop",
						content: [{ type: "text", text: "DONE" }],
					},
				},
			]),
			"DONE",
		);

		assert.equal(
			getTerminalAssistantSummary([
				{
					type: "message",
					message: {
						role: "assistant",
						stopReason: "toolUse",
						content: [{ type: "text", text: "Not final" }],
					},
				},
			]),
			null,
		);

		assert.equal(
			getTerminalAssistantSummary([
				{
					type: "message",
					message: {
						role: "assistant",
						stopReason: "stop",
						content: [{ type: "text", text: "Done" }],
					},
				},
				{
					type: "message",
					message: {
						role: "toolResult",
						content: [{ type: "text", text: "later" }],
					},
				},
			]),
			null,
		);
	});

	void it("only reaps stable terminal summaries for auto-exit background agents", () => {
		assert.equal(shouldReapStableTerminalSummary({ autoExit: true }), true);
		assert.equal(shouldReapStableTerminalSummary({ autoExit: false }), false);
		assert.equal(shouldReapStableTerminalSummary({}), false);
	});

	void it("validates lower-kebab scope-role subagent names", () => {
		for (const name of ["auth-scout", "diff-reviewer", "session-resume-tester", "api-v2-fixer"]) {
			assert.equal(getSubagentNameError(name), null);
		}

		for (const name of [
			undefined,
			"Auth Scout",
			"react_components_ui",
			"react-components-ui-extra-long-tail",
			"this-name-is-way-too-long-for-a-subagent-handle",
			" scout-auth",
		]) {
			assert.match(getSubagentNameError(name) ?? "", /Error: subagent name|Error: name is required/);
		}
	});

	void it("builds deterministic child session titles", () => {
		assert.equal(
			buildSubagentSessionTitle({
				name: "Auth Scout",
				agent: "scout",
				title: "Auth flow reconnaissance",
				task: "Explore web app's auth\nReturn a concise report.",
			}),
			"(scout) Auth flow reconnaissance",
		);

		assert.equal(
			buildSubagentSessionTitle({
				name: "Reviewer",
				title: "Local diff bug review",
				task: "Objective: Review the local diff for high-confidence bugs and summarize findings in detail",
			}),
			"(Reviewer) Local diff bug review",
		);

		assert.equal(
			getSubagentDisplayTitle({
				title: "Fix Login Button On Mobile!!!",
				task: "Task: respond with ok",
			}),
			"Fix login button on mobile",
		);
	});

	void it("pre-creates lineage-only child session file with header", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		writeFileSync(parent, `${JSON.stringify(SESSION_HEADER)}\n`);

		seedChildSession("lineage-only", parent, child, dir);

		assert.equal(existsSync(child), true);
		const entries = JSON.parse(readFileSync(child, "utf8").split("\n")[0]);
		assert.equal(entries.type, "session");
		assert.equal(entries.parentSession, parent);
	});

	void it("writes generated child session titles when seeding session headers", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		writeFileSync(parent, `${JSON.stringify(SESSION_HEADER)}\n`);

		seedChildSession("lineage-only", parent, child, dir, {
			sessionName: "(reviewer) Review sync resume blocking fix",
		});

		const header = JSON.parse(readFileSync(child, "utf8").split("\n")[0]);
		assert.equal(header.name, "(reviewer) Review sync resume blocking fix");
		assert.equal(header.parentSession, parent);
	});

	void it("writes generated child session titles into forked session headers", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		writeFileSync(parent, `${[SESSION_HEADER, MODEL_CHANGE].map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedChildSession("fork", parent, child, dir, {
			sessionName: "(reviewer) Gilfoyle-level review of all changes",
		});

		const header = JSON.parse(readFileSync(child, "utf8").split("\n")[0]);
		assert.equal(header.name, "(reviewer) Gilfoyle-level review of all changes");
		assert.equal(header.parentSession, parent);
	});

	void it("seeds a fork session even when child context window is unknown", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		writeFileSync(parent, `${[SESSION_HEADER, MODEL_CHANGE].map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedChildSession("fork", parent, child, dir);
		const header = JSON.parse(readFileSync(child, "utf8").split("\n")[0]);
		assert.equal(header.parentSession, parent);
	});
});
