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

function writeAgent(dir: string, frontmatter: string) {
	const configDir = join(dir, "agent-root");
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = configDir;
	writeFileSync(
		join(agentsDir, "talker.md"),
		`---\nname: talker\ndescription: Talking worker\n${frontmatter}\n---\n\nTalker body.`,
	);
}

function resolveSessionMode(agent: ReturnType<typeof getEffectiveAgentDefinitions>[number]) {
	return agent.sessionMode ?? "lineage-only";
}

function roster(frontmatter: string, messaging = true) {
	const dir = createTestDir();
	writeAgent(dir, frontmatter);
	const entries = getAgentListEntries(dir, null, resolveSessionMode, { callerAgent: null, callerSpawnable: true });

	return renderAgentListSection(entries, { messaging });
}

const MESSAGING_RULE = /^- messaging: /m;

void describe("roster messaging line: a parent learns the non-default message rules of an agent it may launch", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("states narrowed or widened rules in words from the parent's side, with the rule that explains the line", () => {
		const reminder = roster("message-to: parent, siblings\nmessage-from: none");

		assert.match(reminder, /^ {2}messaging: messages you and its siblings; accepts messages from nobody$/m);
		assert.match(reminder, MESSAGING_RULE);
	});

	void it("states only the field that differs from the default", () => {
		const reminder = roster("message-from: parent:talker");

		assert.match(reminder, /^ {2}messaging: accepts messages from its parent launched from the talker agent$/m);
	});

	void it("names the top-level session once as you when it reads the list, and apart from you when a subagent reads it", () => {
		assert.match(roster("message-from: parent, root"), /^ {2}messaging: accepts messages from you$/m);

		process.env.PI_SUBAGENT_SESSION = join(createTestDir(), "lead.jsonl");
		process.env.PI_SUBAGENT_AGENT = "talker";

		try {
			assert.match(
				roster("message-from: parent, root"),
				/^ {2}messaging: accepts messages from you and the top-level session$/m,
			);
		} finally {
			delete process.env.PI_SUBAGENT_SESSION;
			delete process.env.PI_SUBAGENT_AGENT;
		}
	});

	void it("adds no line or rule for default rules, written or not", () => {
		for (const frontmatter of [
			"model: provider/model",
			"message-to: parent, children\nmessage-from: parent, children",
		]) {
			const reminder = roster(frontmatter);

			assert.doesNotMatch(reminder, /messaging:/);
			assert.doesNotMatch(reminder, MESSAGING_RULE);
		}
	});

	void it("adds no line for an llm-as-a-verifier agent, whose attempts have no messaging", () => {
		const reminder = roster("llm-as-a-verifier: true\nmessage-from: none");

		assert.doesNotMatch(reminder, /messaging:/);
	});

	void it("adds no line when the parent has no messaging tool", () => {
		const reminder = roster("message-from: none", false);

		assert.doesNotMatch(reminder, /messaging:/);
	});
});
