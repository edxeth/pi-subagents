import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	MODEL_CHANGE,
	mkdirSync,
	readFileSync,
	SESSION_HEADER,
	writeFileSync,
} from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { getSessionCacheDir, subagentsExtension } from "../support/project.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";
import { isolateAmbientSpawnGrant, withoutAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { buildSubagentSessionTitle, getSubagentDisplayTitle } from "../../src/agents/titles.ts";
import {
	getTerminalAssistantSummary,
	shouldReapStableTerminalSummary,
} from "../../src/child-run/watch/terminal-summary.ts";
import { enforceAgentFrontmatter } from "../../src/launch/policy.ts";
import { resetSubagentState } from "../support/running-subagents.ts";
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

void describe("ambient agents and runtime paths", () => {
	afterEach(() => {
		resetSubagentState();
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

	void it("refuses a lineage-only launch without a parent session file and says how to get one", async () => {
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
});
