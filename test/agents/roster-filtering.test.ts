import { getAgentListEntries, getAgentListSignature, renderAgentListReminder } from "../../src/agents/agent-list.ts";
import { getEffectiveAgentDefinitions } from "../../src/agents/definitions.ts";
import subagentsExtension from "../../src/subagents.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { resetSubagentStateForTest } from "../support/project.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";

function writeAgents(dir: string): string {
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

		const root = getAgentListEntries(dir, resolveSessionMode, {
			callerAgent: null,
			callerSpawnable: true,
		});

		assert.deepEqual(
			root.map((entry) => entry.name),
			["public", "root-only"],
		);

		const child = getAgentListEntries(dir, resolveSessionMode, {
			callerAgent: "caller-agent",
			callerSpawnable: ["public", "other-only", "root-only"],
		});

		assert.deepEqual(
			child.map((entry) => entry.name),
			["other-only", "public"].toSorted(),
		);
		const reminder = renderAgentListReminder(child);
		assert.match(reminder, /`other-only`: Caller worker/);
		assert.doesNotMatch(reminder, /root-only/);
	});

	void it("renders spawning grants and includes visibility changes in the signature", () => {
		const dir = createTestDir();
		const agentsDir = writeAgents(dir);
		const options = { callerAgent: "caller-agent", callerSpawnable: true as const };
		const before = getAgentListEntries(dir, resolveSessionMode, options);
		const reminder = renderAgentListReminder(before);
		assert.match(reminder, /spawning: scout, reviewer/);
		assert.match(reminder, /spawn-depth: 2/);
		assert.match(reminder, /spawn-width: 3/);

		const signature = getAgentListSignature(before);
		writeFileSync(
			join(agentsDir, "other-only.md"),
			`---\nname: other-only\ndescription: Caller worker\nvisible-to: all\nspawning: scout, reviewer\nspawn-depth: 2\nspawn-width: 3\n---\n\nCaller body.`,
		);
		assert.notEqual(signature, getAgentListSignature(getAgentListEntries(dir, resolveSessionMode, options)));
	});

	void it("emits a superseding no-agents reminder when filtering empties a roster", async () => {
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

		const results = await host.emitAndCollect(
			{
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
			},
			extensionContext({ cwd: dir, hasUI: false, sessionManager: SessionManager.inMemory(dir) }),
		);

		// The roster handler is the only `before_agent_start` handler that answers.
		const message = results.find((candidate) => candidate?.message)?.message;
		assert.ok(message);
		// The superseding roster carries the empty filtered roster and its signature.
		assert.deepEqual(message.details, {
			entries: [],
			signature: getAgentListSignature([]),
			supersedes: true,
		});
		assert.ok(!Array.isArray(message.content));
		assert.match(message.content, /No agents are spawnable in this session/);
		assert.doesNotMatch(message.content, /root-only|other-only|public/);

		await host.shutdownSession(extensionContext({ cwd: dir, hasUI: false }));
	});
});
