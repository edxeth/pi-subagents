import { getAgentListEntries, renderAgentListSection } from "../../src/agents/agent-list.ts";
import { getEffectiveAgentDefinitions } from "../../src/agents/definitions.ts";
import subagentsExtension from "../../src/subagents.ts";
import { type BeforeAgentStartEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { resetSubagentStateForTest } from "../support/project.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";

function writeAgents(dir: string) {
	const configDir = join(dir, "agent-root");
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = configDir;
	writeFileSync(
		join(agentsDir, "public.md"),
		`---\nname: public\ndescription: Public worker\nvisible-to: all\n---\n\nPublic body.`,
	);
	writeFileSync(
		join(agentsDir, "root-only.md"),
		`---\nname: root-only\ndescription: Root worker\nvisible-to: root\n---\n\nRoot body.`,
	);
	writeFileSync(
		join(agentsDir, "other-only.md"),
		`---\nname: other-only\ndescription: Caller worker\nvisible-to: caller-agent\nspawning: scout, reviewer\nspawn-depth: 2\nspawn-width: 3\n---\n\nCaller body.`,
	);

	return agentsDir;
}

function resolveSessionMode(agent: ReturnType<typeof getEffectiveAgentDefinitions>[number]) {
	return agent.sessionMode ?? "lineage-only";
}

void describe("roster filtering", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("filters root and child rosters by visibility and caller whitelist", () => {
		const dir = createTestDir();
		writeAgents(dir);

		const root = getAgentListEntries(dir, null, resolveSessionMode, {
			callerAgent: null,
			callerSpawnable: true,
			callerHasUI: false,
		}).entries;

		assert.deepEqual(
			root.map((entry) => entry.name),
			["public", "root-only"],
		);

		const child = getAgentListEntries(dir, null, resolveSessionMode, {
			callerAgent: "caller-agent",
			callerSpawnable: ["public", "other-only", "root-only"],
			callerHasUI: false,
		}).entries;

		assert.deepEqual(
			child.map((entry) => entry.name),
			["other-only", "public"].toSorted(),
		);
		const reminder = renderAgentListSection(child);
		assert.match(reminder, /`other-only`: Caller worker/);
		assert.doesNotMatch(reminder, /root-only/);
	});

	void it("renders spawning grants and drops an agent from the section once it is no longer visible", () => {
		const dir = createTestDir();
		const agentsDir = writeAgents(dir);
		const options = { callerAgent: "caller-agent", callerSpawnable: true as const, callerHasUI: false };
		const before = getAgentListEntries(dir, null, resolveSessionMode, options).entries;
		const reminder = renderAgentListSection(before);
		assert.match(reminder, /^ {2}can launch: scout, reviewer \(2 levels deep, 3 at a time\)$/m);

		writeFileSync(
			join(agentsDir, "other-only.md"),
			`---\nname: other-only\ndescription: Caller worker\nvisible-to: root\nspawning: scout, reviewer\nspawn-depth: 2\nspawn-width: 3\n---\n\nCaller body.`,
		);
		assert.doesNotMatch(
			renderAgentListSection(getAgentListEntries(dir, null, resolveSessionMode, options).entries),
			/other-only/,
		);
	});

	void it("sets a no-agents section when filtering empties a list of described agents", async () => {
		const dir = createTestDir();
		writeAgents(dir);
		process.env.PI_SUBAGENT_AGENT = "hidden-child";
		process.env.PI_SUBAGENT_SPAWNABLE = "missing-agent";
		const host = new SubagentsExtensionHost();
		subagentsExtension(host.api);

		host.emit(
			{ type: "session_start", reason: "startup" },
			extensionContext({ cwd: dir, hasUI: false, sessionManager: SessionManager.inMemory(dir) }),
		);

		const event: BeforeAgentStartEvent = {
			type: "before_agent_start",
			messageType: "user",
			prompt: "",
			systemPrompt: "",
			systemPromptOptions: {
				cwd: dir,
				selectedTools: [],
				hiddenTools: [],
				toolSnippets: {},
				toolGuidelines: {},
				promptGuidelines: [],
				appendSystemPrompt: "",
				sections: {},
				contextFiles: [],
				skills: [],
			},
		};

		const results = await host.emitAndCollect(
			event,
			extensionContext({ cwd: dir, hasUI: false, sessionManager: SessionManager.inMemory(dir) }),
		);

		assert.ok(
			results.every((result) => result === undefined),
			"the list is a section, not a message",
		);
		const section = event.systemPromptOptions.sections.subagents;
		assert.match(section ?? "", /^You can launch these agents[^\n]*\nNo agents can be launched in this session\.\n/);
		assert.doesNotMatch(section ?? "", /root-only|other-only|public/);

		await host.shutdownSession(extensionContext({ cwd: dir, hasUI: false }));
	});
});
