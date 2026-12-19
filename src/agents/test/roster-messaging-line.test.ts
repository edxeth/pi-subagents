import { getAgentListEntries, renderAgentListSection } from "../agent-list.ts";
import { getEffectiveAgentDefinitions } from "../definitions.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { resetSubagentStateForTest } from "../../../test/support/project.ts";

function writeAgents(dir: string, agents: Record<string, string>) {
	const configDir = join(dir, "agent-root");
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = configDir;

	for (const [name, frontmatter] of Object.entries(agents)) {
		writeFileSync(
			join(agentsDir, `${name}.md`),
			`---\nname: ${name}\ndescription: ${name} worker\n${frontmatter}\n---\n\nBody.`,
		);
	}
}

function resolveSessionMode(agent: ReturnType<typeof getEffectiveAgentDefinitions>[number]) {
	return agent.sessionMode ?? "lineage-only";
}

function roster(agents: Record<string, string>, messaging = true) {
	const dir = createTestDir();
	writeAgents(dir, agents);

	const entries = getAgentListEntries(dir, null, resolveSessionMode, {
		callerAgent: null,
		callerSpawnable: true,
		callerHasUI: false,
	}).entries;

	return renderAgentListSection(entries, { messaging });
}

function messagingLineOf(reminder: string, agent: string) {
	const lines = reminder.split("\n");
	const start = lines.findIndex((line) => line.startsWith(`- \`${agent}\``));
	const end = lines.findIndex((line, index) => index > start && !line.startsWith("  "));

	return lines.slice(start + 1, end).find((line) => line.startsWith("  messaging: "));
}

function asSubagentReader<T>(env: Record<string, string>, read: () => T) {
	process.env.PI_SUBAGENT_SESSION = join(createTestDir(), "lead.jsonl");
	process.env.PI_SUBAGENT_AGENT = "lead";
	Object.assign(process.env, env);

	try {
		return read();
	} finally {
		for (const key of ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_AGENT", ...Object.keys(env)]) delete process.env[key];
	}
}

const MESSAGING_RULE = /^- messaging: /m;

void describe("roster messaging line: the parent learns how messages with an agent it may launch differ from the usual case", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("says when you cannot message it or it cannot message you, with the rule that explains the line", () => {
		const reminder = roster({ quiet: "message-to: none\nmessage-from: children" });

		assert.equal(messagingLineOf(reminder, "quiet"), "  messaging: you cannot message it; it cannot message you");
		assert.match(reminder, MESSAGING_RULE);
	});

	void it("reads an exclusion rule by its effect, never as a contradiction", () => {
		assert.equal(
			messagingLineOf(roster({ shy: "message-from: -parent" }), "shy"),
			"  messaging: you cannot message it",
		);
		assert.equal(messagingLineOf(roster({ fine: "message-from: -children" }), "fine"), undefined);
	});

	void it("says it cannot message you when the tool is denied, whatever its message-to allows", () => {
		const reminder = roster({ muted: "message-to: parent, siblings\ndeny-tools: subagent_message" });

		assert.equal(messagingLineOf(reminder, "muted"), "  messaging: it cannot message you");
	});

	void it("names the siblings each side reaches, checking both agents' rules", () => {
		const reminder = roster({
			talker: "message-to: parent, siblings",
			listener: "message-from: parent, siblings",
			plain: "model: provider/model",
		});

		assert.equal(messagingLineOf(reminder, "talker"), "  messaging: it can message siblings launched from listener");
		assert.equal(messagingLineOf(reminder, "listener"), "  messaging: siblings launched from talker can message it");
		assert.equal(messagingLineOf(reminder, "plain"), undefined);
	});

	void it("says its siblings when it reaches every agent in the list", () => {
		const reminder = roster({ open: "message-to: parent, siblings\nmessage-from: parent, siblings" });

		assert.equal(
			messagingLineOf(reminder, "open"),
			"  messaging: it can message its siblings; its siblings can message it",
		);
	});

	void it("adds no line for a rule that works like the default for the reader", () => {
		const reminder = roster({
			"rooted-scout": "message-from: parent, root",
			reordered: "message-to: children, parent",
		});

		assert.doesNotMatch(reminder, /messaging:/);
		assert.doesNotMatch(reminder, MESSAGING_RULE);
	});

	void it("checks an agent-qualified parent against the reader that would launch it", () => {
		const agents = { lead: "model: provider/model", picky: "message-from: parent:lead" };

		assert.equal(messagingLineOf(roster(agents), "picky"), "  messaging: you cannot message it");
		assert.equal(
			asSubagentReader({}, () => messagingLineOf(roster(agents), "picky")),
			undefined,
		);
	});

	void it("leaves out what the reader's own rules already refuse every such agent", () => {
		const reminder = asSubagentReader(
			{ PI_SUBAGENT_MESSAGE_FROM: "parent, children:worker", PI_SUBAGENT_MESSAGE_TO: "parent" },
			() => roster({ worker: "message-to: none", helper: "message-to: none\nmessage-from: none" }),
		);

		assert.equal(messagingLineOf(reminder, "worker"), "  messaging: it cannot message you");
		assert.equal(messagingLineOf(reminder, "helper"), undefined);
	});

	void it("says an llm-as-a-verifier agent neither sends nor receives, and never counts it among the siblings", () => {
		const reminder = roster({
			judge: "llm-as-a-verifier: true\nmessage-to: parent, siblings",
			open: "message-to: parent, siblings\nmessage-from: parent, siblings",
		});

		assert.equal(messagingLineOf(reminder, "judge"), "  messaging: you cannot message it; it cannot message you");
		assert.equal(
			messagingLineOf(reminder, "open"),
			"  messaging: it can message siblings launched from open; siblings launched from open can message it",
		);
	});

	void it("adds no line when the parent has no messaging tool", () => {
		assert.doesNotMatch(roster({ quiet: "message-from: none" }, false), /messaging:/);
	});
});
