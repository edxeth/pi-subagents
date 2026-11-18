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
import {
	buildSubagentSessionTitleForTest,
	getSessionArtifactDir,
	getSubagentAgentOverrideErrorForTest,
	getSubagentAgentRequirementErrorForTest,
	getSubagentDisplayTitleForTest,
	getSubagentNameErrorForTest,
	getTerminalAssistantSummaryForTest,
	resetSubagentStateForTest,
	resolveEffectiveSessionModeForTest,
	resolveSubagentBlockingForTest,
	resolveSubagentConfigDir,
	resolveSubagentRuntimePathsForTest,
	seedSubagentSessionFileForTest,
	shouldReapStableTerminalSummaryForTest,
	subagentsExtension,
	writeSystemPromptArtifactForTest,
} from "../support/project.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";
import { isolateAmbientSpawnGrant, withoutAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

/** Register the real extension factory on a fresh recording host. */
function startRecordedSubagentsExtension(): SubagentsExtensionHost {
	const host = new SubagentsExtensionHost();
	subagentsExtension(host.api);

	return host;
}

void describe("ambient agents and runtime paths", () => {
	afterEach(() => {
		resetSubagentStateForTest();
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
		const missing = getSubagentAgentRequirementErrorForTest({ name: "No agent", task: "Work" }, null);
		assert.equal(missing?.details.error, "agent_required");

		const unknown = getSubagentAgentRequirementErrorForTest(
			{ name: "Unknown", task: "Work", agent: "does-not-exist" },
			null,
		);

		assert.equal(unknown?.details.error, "agent_not_found");
		assert.equal(unknown?.details.agent, "does-not-exist");
	});

	void it("ignores frontmatter-governed call-time duplicates for named agents", () => {
		const defs = {
			path: "/tmp/reviewer.md",
			mode: "interactive" as const,
			async: true,
			cwd: "./agents/reviewer",
		};

		const override = getSubagentAgentOverrideErrorForTest(
			{
				agent: "reviewer",
				background: true,
				blocking: true,
				model: "gpt-x",
				systemPrompt: "override",
				skills: "debugger",
				tools: "bash",
				cwd: "packages/worker",
			},
			defs,
		);

		assert.equal(override, null);
	});

	void it("allows redundant launch-time execution values that match named-agent frontmatter", () => {
		const defs = {
			path: "/tmp/reviewer.md",
			mode: "background" as const,
			async: true,
		};

		assert.equal(
			getSubagentAgentOverrideErrorForTest({ agent: "reviewer", background: true, blocking: false }, defs),
			null,
		);
	});

	void it("derives session mode from agent frontmatter alone", () => {
		const defs = {
			path: "/tmp/reviewer.md",
			mode: "interactive" as const,
			async: true,
			sessionMode: "lineage-only" as const,
		};

		assert.equal(resolveEffectiveSessionModeForTest({ agent: "reviewer" }, defs), "lineage-only");
		assert.equal(
			resolveEffectiveSessionModeForTest({ agent: "reviewer" }, { ...defs, sessionMode: "fork" as const }),
			"fork",
		);
		assert.equal(
			resolveEffectiveSessionModeForTest(
				{ agent: "reviewer" },
				{ path: "/tmp/reviewer.md", mode: "interactive" as const },
			),
			"lineage-only",
		);
	});

	void it("ignores launch-time async/blocking; only agent frontmatter async controls sync policy", () => {
		assert.equal(resolveSubagentBlockingForTest({ async: false }, { async: true }), false);
		assert.equal(resolveSubagentBlockingForTest({ async: true }, { async: false }), true);
		assert.equal(resolveSubagentBlockingForTest({ async: false }, null), false);
		assert.equal(resolveSubagentBlockingForTest({}, { async: false }), true);
		assert.equal(resolveSubagentBlockingForTest({}, { async: true }), false);
		assert.equal(resolveSubagentBlockingForTest({}, null), false);
		assert.equal(resolveSubagentBlockingForTest({ blocking: true }, { async: true }), false);
		assert.equal(resolveSubagentBlockingForTest({ blocking: false }, { async: false }), true);
		assert.equal(resolveSubagentBlockingForTest({ blocking: true }, {}), false);

		const blockingOverride = getSubagentAgentOverrideErrorForTest(
			{ agent: "reviewer", async: false },
			{ path: "/tmp/reviewer.md", mode: "interactive" },
		);

		assert.equal(blockingOverride, null);

		const harmlessAsync = getSubagentAgentOverrideErrorForTest(
			{ agent: "reviewer", async: true },
			{ path: "/tmp/reviewer.md", mode: "interactive", async: true },
		);

		assert.equal(harmlessAsync, null);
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

	void it("prefers a target project's .pi/agent dir for subagent config isolation", () => {
		const dir = createTestDir();
		const target = join(dir, "target");
		const localAgentDir = join(target, ".pi", "agent");
		mkdirSync(localAgentDir, { recursive: true });

		assert.equal(resolveSubagentConfigDir("target", dir), localAgentDir);
		assert.equal(resolveSubagentConfigDir("missing", dir), null);
		assert.equal(resolveSubagentConfigDir(null, target), localAgentDir);
	});

	void it("stores child sessions under the child agent dir when cwd has its own .pi/agent", () => {
		const dir = createTestDir();
		const target = join(dir, "packages", "worker");
		const localAgentDir = join(target, ".pi", "agent");
		mkdirSync(localAgentDir, { recursive: true });

		const parentSessionDir = join(dir, "parent-sessions");
		const paths = resolveSubagentRuntimePathsForTest({ cwd: "packages/worker" }, null, dir, parentSessionDir);
		assert.equal(paths.effectiveCwd, target);
		assert.equal(paths.localAgentConfigDir, localAgentDir);
		assert.equal(paths.effectiveAgentConfigDir, localAgentDir);
		assert.equal(paths.targetCwdForSession, target);
		assert.equal(
			paths.sessionDir,
			join(localAgentDir, "sessions", `--${target.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`),
		);
	});

	void it("falls back to the global agent dir for child sessions when no local config exists", () => {
		const dir = createTestDir();
		const globalAgentDir = join(dir, "global-agent");
		mkdirSync(globalAgentDir, { recursive: true });
		const original = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = globalAgentDir;

		try {
			const parentSessionDir = join(dir, "parent-sessions");
			const paths = resolveSubagentRuntimePathsForTest({ cwd: "missing-child" }, null, dir, parentSessionDir);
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

		const artifactPath = writeSystemPromptArtifactForTest("Spec Agent", systemPrompt, {
			cwd: dir,
			sessionManager: { getSessionId: () => sessionId },
		});

		assert.equal(readFileSync(artifactPath, "utf8"), systemPrompt);
		assert.ok(artifactPath.startsWith(join(getSessionArtifactDir(dir, sessionId), "context", "spec-agent-sysprompt-")));
		assert.match(artifactPath, /\.md$/);
	});

	void it("detects terminal assistant summaries only after final non-tool-use output", () => {
		assert.equal(
			getTerminalAssistantSummaryForTest([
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
			getTerminalAssistantSummaryForTest([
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
			getTerminalAssistantSummaryForTest([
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
		assert.equal(shouldReapStableTerminalSummaryForTest({ autoExit: true }), true);
		assert.equal(shouldReapStableTerminalSummaryForTest({ autoExit: false }), false);
		assert.equal(shouldReapStableTerminalSummaryForTest({}), false);
	});

	void it("validates lower-kebab scope-role subagent names", () => {
		for (const name of ["auth-scout", "diff-reviewer", "session-resume-tester", "api-v2-fixer"]) {
			assert.equal(getSubagentNameErrorForTest(name), null);
		}

		for (const name of [
			undefined,
			"Auth Scout",
			"react_components_ui",
			"react-components-ui-extra-long-tail",
			"this-name-is-way-too-long-for-a-subagent-handle",
			" scout-auth",
		]) {
			assert.match(getSubagentNameErrorForTest(name) ?? "", /Error: subagent name|Error: name is required/);
		}
	});

	void it("builds deterministic child session titles", () => {
		assert.equal(
			buildSubagentSessionTitleForTest({
				name: "Auth Scout",
				agent: "scout",
				title: "Auth flow reconnaissance",
				task: "Explore web app's auth\nReturn a concise report.",
			}),
			"[scout] Auth flow reconnaissance",
		);

		assert.equal(
			buildSubagentSessionTitleForTest({
				name: "Reviewer",
				title: "Local diff bug review",
				task: "Objective: Review the local diff for high-confidence bugs and summarize findings in detail",
			}),
			"[Reviewer] Local diff bug review",
		);

		assert.equal(
			getSubagentDisplayTitleForTest({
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

		seedSubagentSessionFileForTest("lineage-only", parent, child, dir);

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

		seedSubagentSessionFileForTest("lineage-only", parent, child, dir, {
			sessionName: "[reviewer] Review sync resume blocking fix",
		});

		const header = JSON.parse(readFileSync(child, "utf8").split("\n")[0]);
		assert.equal(header.name, "[reviewer] Review sync resume blocking fix");
		assert.equal(header.parentSession, parent);
	});

	void it("writes generated child session titles into forked session headers", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		writeFileSync(parent, `${[SESSION_HEADER, MODEL_CHANGE].map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedSubagentSessionFileForTest("fork", parent, child, dir, {
			sessionName: "[reviewer] Gilfoyle-level review of all changes",
		});

		const header = JSON.parse(readFileSync(child, "utf8").split("\n")[0]);
		assert.equal(header.name, "[reviewer] Gilfoyle-level review of all changes");
		assert.equal(header.parentSession, parent);
	});

	void it("seeds a fork session even when child context window is unknown", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		writeFileSync(parent, `${[SESSION_HEADER, MODEL_CHANGE].map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		// No context window provided — should succeed and produce a valid child session.
		seedSubagentSessionFileForTest("fork", parent, child, dir);
		const header = JSON.parse(readFileSync(child, "utf8").split("\n")[0]);
		assert.equal(header.parentSession, parent);
	});
});
