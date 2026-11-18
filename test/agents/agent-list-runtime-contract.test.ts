import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import {
	getAgentListEntriesForTest,
	renderAgentListReminderForTest,
	resetSubagentStateForTest,
} from "../support/project.ts";
import { rosterBlock, rosterField } from "../support/roster-field.ts";

function createAgentRoot() {
	const baseCwd = createTestDir();
	const configDir = join(baseCwd, "agent-root");
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });

	return { baseCwd, agentsDir };
}

function withAgentRoot<T>(agentsDir: string, run: () => T): T {
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(agentsDir, "..");

	try {
		return run();
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
}

function writeAgent(agentsDir: string, name: string, frontmatter: string): void {
	writeFileSync(
		join(agentsDir, `${name}.md`),
		`---\nname: ${name}\ndescription: ${name} behavior\n${frontmatter}\n---\n\nAgent body.`,
	);
}

function blockFor(reminder: string, name: string): string {
	return rosterBlock(reminder, name) ?? "";
}

void describe("agent-list runtime contract", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("describes explicit async contracts separately from the await-all session override", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "sync-worker", "async: false");
		writeAgent(agentsDir, "async-worker", "async: true");
		writeAgent(agentsDir, "default-worker", "");

		withAgentRoot(agentsDir, () => {
			const entries = getAgentListEntriesForTest(baseCwd);
			const reminder = renderAgentListReminderForTest(entries);
			assert.equal(rosterField(reminder, "sync-worker", "tool_return"), "wait_here");
			assert.equal(rosterField(reminder, "async-worker", "tool_return"), "later_message");
			assert.equal(rosterField(reminder, "default-worker", "tool_return"), "later_message");
			// The shared line alone answers for no agent: a name the roster does not hold has no value.
			assert.equal(rosterField(reminder, "absent-worker", "tool_return"), undefined);
			// A name is compared literally: "s.nc-worker" is absent, although as a pattern its dot matches "sync-worker".
			assert.equal(rosterField(reminder, "s.nc-worker", "tool_return"), undefined);
			// Two of the three entries report later, so the roster states that once and only the exception has a line.
			assert.match(reminder, /^Unless an entry has its own line for a field: tool_return: later_message, /m);
			assert.match(blockFor(reminder, "sync-worker"), /^ {2}tool_return: wait_here$/m);
			assert.doesNotMatch(blockFor(reminder, "async-worker"), /tool_return:/);
			assert.doesNotMatch(blockFor(reminder, "default-worker"), /tool_return:/);

			const awaitedReminder = renderAgentListReminderForTest(entries, { awaitAllLaunches: true });

			for (const name of ["sync-worker", "async-worker", "default-worker"]) {
				assert.equal(rosterField(awaitedReminder, name, "tool_return"), "wait_here");
			}
		});
	});

	void it("keeps every behavior line in the entry of a roster with one agent", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "only-worker", "mode: background");

		withAgentRoot(agentsDir, () => {
			const reminder = renderAgentListReminderForTest(getAgentListEntriesForTest(baseCwd));

			assert.doesNotMatch(reminder, /Unless an entry has its own line/);
			assert.match(
				blockFor(reminder, "only-worker"),
				/\n {2}tool_return: later_message\n {2}runs_as: hidden_process\n {2}context: fresh_chat_needs_full_brief\n {2}completion: exits_automatically/,
			);
		});
	});

	void it("includes model guidance when an agent allows overrides without a default model", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "open-model", "allow-model-override: true");

		withAgentRoot(agentsDir, () => {
			const reminder = renderAgentListReminderForTest(getAgentListEntriesForTest(baseCwd));
			assert.match(reminder, /models: any model ref/);
			assert.match(reminder, /`models:` lists accepted overrides/);
		});
	});

	void it("includes model guidance for a default model even when overrides are disabled", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "pinned-model", "model: provider/model\nallow-model-override: false");

		withAgentRoot(agentsDir, () => {
			const reminder = renderAgentListReminderForTest(getAgentListEntriesForTest(baseCwd));
			assert.match(reminder, /default_model: provider\/model/);
			assert.match(reminder, /`models:` lists accepted overrides/);
			assert.doesNotMatch(blockFor(reminder, "pinned-model"), /\n {2}models:/);
		});
	});

	void it("renders tagged model IDs with their thinking level and tells the model to copy refs whole", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(
			agentsDir,
			"tagged-model",
			"model: synthetic/engine:latest\nthinking: low\nallowed-models: synthetic/engine:1017, synthetic/engine:1017:high",
		);
		writeAgent(agentsDir, "registered-tag", "model: synthetic/engine:high\nthinking: low");

		withAgentRoot(agentsDir, () => {
			const entries = getAgentListEntriesForTest(baseCwd);
			const reminder = renderAgentListReminderForTest(entries);
			const tagged = blockFor(reminder, "tagged-model");
			assert.match(tagged, /\n {2}default_model: synthetic\/engine:latest:low\n/);
			assert.match(
				tagged,
				/\n {2}models: synthetic\/engine:latest:low \| synthetic\/engine:1017 \| synthetic\/engine:1017:high$/,
			);
			assert.doesNotMatch(reminder, /split `provider\/model:thinking`/);
			assert.match(reminder, /Copy a listed ref whole into `model`/);

			const withRegistry = renderAgentListReminderForTest(entries, {
				isKnownModel: (ref) => ref === "synthetic/engine:high",
			});

			assert.match(blockFor(withRegistry, "registered-tag"), /\n {2}default_model: synthetic\/engine:high:low\n/);
		});
	});

	void it("adds verifier handling guidance only when a roster entry is marked for fan-out", () => {
		const marked = createAgentRoot();
		writeAgent(marked.agentsDir, "verified-worker", "llm-as-a-verifier: true");
		withAgentRoot(marked.agentsDir, () => {
			const reminder = renderAgentListReminderForTest(getAgentListEntriesForTest(marked.baseCwd));
			assert.match(reminder, /`llm-as-a-verifier: true`: one launch/);
		});

		const plain = createAgentRoot();
		writeAgent(plain.agentsDir, "plain-worker", "");
		withAgentRoot(plain.agentsDir, () => {
			const reminder = renderAgentListReminderForTest(getAgentListEntriesForTest(plain.baseCwd));
			assert.doesNotMatch(reminder, /`llm-as-a-verifier: true`: one launch/);
		});
	});

	// Found in review: the advice names subagent_message and subagent_wait_answer, so it is only for agents whose
	// children get both and may ask this session (`canAskParent`, as the child decides at launch).
	// ADR 0007: a parent whose children can ask is told to keep its tool calls short with background_command.
	void it("tells a parent whose hidden children can ask to run long commands with background_command, when the tool is active", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "asker", "mode: background\nasync: true");
		writeAgent(agentsDir, "silent", "mode: background\nasync: true\nmessage-to: none");

		withAgentRoot(agentsDir, () => {
			const entries = getAgentListEntriesForTest(baseCwd);

			const rule =
				/\n- A subagent's message reaches you only after your whole tool batch returns\. While a subagent that can ask you runs, start a command expected to take over a minute with background_command, do only independent work meanwhile, and rely on its result only after its exit message \(exit status and log\) arrives\.\n/;

			assert.match(renderAgentListReminderForTest(entries, { messaging: true, backgroundCommand: true }), rule);
			assert.doesNotMatch(
				renderAgentListReminderForTest(entries, { messaging: true }),
				/background_command/,
				"the tool is not active (denied, or orchestrator mode)",
			);
			assert.doesNotMatch(
				renderAgentListReminderForTest(
					entries.filter((entry) => entry.name !== "asker"),
					{ messaging: true, backgroundCommand: true },
				),
				/background_command/,
				"no listed agent can ask",
			);
		});
	});

	void it("offers the back-and-forth advice only for hidden agents that can ask this session, and names the others", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "asker", "mode: background\nasync: true");
		writeAgent(agentsDir, "no-wait", "mode: background\nasync: true\ndeny-tools: subagent_wait_answer");
		writeAgent(agentsDir, "no-parent", "mode: background\nasync: true\nmessage-to: children");
		writeAgent(agentsDir, "silent", "mode: background\nasync: true\nmessage-to: none");
		// Found in review: its launches run verifier attempts, which get neither messaging tool (`child-messaging.ts`).
		writeAgent(agentsDir, "verifier", "mode: background\nasync: true\nllm-as-a-verifier: true");

		withAgentRoot(agentsDir, () => {
			const entries = getAgentListEntriesForTest(baseCwd);

			assert.match(
				renderAgentListReminderForTest(entries, { messaging: true }),
				/\n- For a back-and-forth with a runs_as=hidden_process subagent while it runs, brief it to ask each step with subagent_message kind question and wait with subagent_wait_answer; answer with reply_to\. A resume per turn restarts it\. These agents cannot ask you: `no-parent`, `no-wait`, `silent`, `verifier`\.\n/,
			);
			assert.doesNotMatch(
				renderAgentListReminderForTest(
					entries.filter((entry) => entry.name !== "asker"),
					{ messaging: true },
				),
				/back-and-forth/,
				"no listed agent can ask",
			);
		});
	});
});
