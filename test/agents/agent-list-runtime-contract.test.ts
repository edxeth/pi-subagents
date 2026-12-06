import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import {
	getAgentListEntriesForTest,
	renderAgentListSectionForTest,
	resetSubagentStateForTest,
} from "../support/project.ts";
import { rosterBlock, rosterBehavior } from "../support/roster-field.ts";

function createAgentRoot() {
	const baseCwd = createTestDir();
	const configDir = join(baseCwd, "agent-root");
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });

	return { baseCwd, agentsDir };
}

function withAgentRoot<T>(agentsDir: string, run: () => T) {
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(agentsDir, "..");

	try {
		return run();
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
}

function writeAgent(agentsDir: string, name: string, frontmatter: string) {
	writeFileSync(
		join(agentsDir, `${name}.md`),
		`---\nname: ${name}\ndescription: ${name} behavior\n${frontmatter}\n---\n\nAgent body.`,
	);
}

function blockFor(reminder: string, name: string) {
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
			const reminder = renderAgentListSectionForTest(entries);
			assert.equal(rosterBehavior(reminder, "sync-worker", "tool_return"), "wait_here");
			assert.equal(rosterBehavior(reminder, "async-worker", "tool_return"), "later_message");
			assert.equal(rosterBehavior(reminder, "default-worker", "tool_return"), "later_message");
			assert.equal(rosterBehavior(reminder, "absent-worker", "tool_return"), undefined);
			assert.equal(rosterBehavior(reminder, "s.nc-worker", "tool_return"), undefined);
			assert.match(reminder, /^Shared behavior: later_message, /m);
			assert.match(blockFor(reminder, "sync-worker"), /^ {2}behavior: wait_here$/m);
			assert.doesNotMatch(blockFor(reminder, "async-worker"), /behavior:/);
			assert.doesNotMatch(blockFor(reminder, "default-worker"), /behavior:/);

			const awaitedReminder = renderAgentListSectionForTest(entries, { awaitAllLaunches: true });

			for (const name of ["sync-worker", "async-worker", "default-worker"]) {
				assert.equal(rosterBehavior(awaitedReminder, name, "tool_return"), "wait_here");
			}
		});
	});

	void it("keeps every behavior line in the entry of a roster with one agent", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "only-worker", "mode: background");

		withAgentRoot(agentsDir, () => {
			const reminder = renderAgentListSectionForTest(getAgentListEntriesForTest(baseCwd));

			assert.doesNotMatch(reminder, /Shared behavior/);
			assert.match(
				blockFor(reminder, "only-worker"),
				/\n {2}behavior: later_message, hidden_process, fresh_chat_needs_full_brief, exits_automatically\n/,
			);
		});
	});

	void it("explains each behavior label only when an entry shows it", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "hidden-worker", "mode: background");

		withAgentRoot(agentsDir, () => {
			const entries = getAgentListEntriesForTest(baseCwd);
			const hidden = renderAgentListSectionForTest(entries);

			for (const label of ["later_message", "hidden_process", "fresh_chat_needs_full_brief", "exits_automatically"]) {
				assert.match(hidden, new RegExp(`^- ${label}: `, "m"));
			}

			for (const label of [
				"wait_here",
				"visible_terminal",
				"copy_of_this_chat",
				"human_or_agent_must_finish",
				"own_worktree",
			]) {
				assert.doesNotMatch(hidden, new RegExp(`^- ${label}: `, "m"));
			}

			const awaited = renderAgentListSectionForTest(entries, { awaitAllLaunches: true });
			assert.match(
				awaited,
				/^- wait_here: the call waits until the subagent finishes\. In this session every launch waits/m,
			);
			assert.doesNotMatch(awaited, /^- later_message: /m);
		});
	});

	void it("includes model guidance when an agent allows overrides without a default model", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "open-model", "allow-model-override: true");

		withAgentRoot(agentsDir, () => {
			const reminder = renderAgentListSectionForTest(getAgentListEntriesForTest(baseCwd));
			assert.match(reminder, /\n {2}models: any model ref$/m);
			assert.match(reminder, /`any model ref` accepts any available model/);
		});
	});

	void it("includes model guidance for a default model even when overrides are disabled", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "pinned-model", "model: provider/model\nallow-model-override: false");

		withAgentRoot(agentsDir, () => {
			const reminder = renderAgentListSectionForTest(getAgentListEntriesForTest(baseCwd));
			assert.match(blockFor(reminder, "pinned-model"), /\n {2}models: provider\/model \(default; no overrides\)$/);
			assert.match(reminder, /the ref marked \(default\) runs when model and thinking are omitted/);
			assert.match(
				reminder,
				/marked \(default; no overrides\), or with no models line, ignores model and thinking overrides/,
			);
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
			const reminder = renderAgentListSectionForTest(entries);
			const tagged = blockFor(reminder, "tagged-model");
			assert.match(
				tagged,
				/\n {2}models: synthetic\/engine:latest:low \(default\) \| synthetic\/engine:1017 \| synthetic\/engine:1017:high$/,
			);
			assert.doesNotMatch(reminder, /split `provider\/model:thinking`/);
			assert.match(reminder, /Copy a listed ref whole into `model`/);

			const withRegistry = renderAgentListSectionForTest(entries, {
				isKnownModel: (ref) => ref === "synthetic/engine:high",
			});

			assert.match(
				blockFor(withRegistry, "registered-tag"),
				/\n {2}models: synthetic\/engine:high:low \(default\) \| any model ref$/,
			);
		});
	});

	void it("adds verifier handling guidance only when a roster entry is marked for fan-out", () => {
		const marked = createAgentRoot();
		writeAgent(marked.agentsDir, "verified-worker", "llm-as-a-verifier: true");
		withAgentRoot(marked.agentsDir, () => {
			const reminder = renderAgentListSectionForTest(getAgentListEntriesForTest(marked.baseCwd));
			assert.match(reminder, /`llm-as-a-verifier: true`: one launch/);
		});

		const plain = createAgentRoot();
		writeAgent(plain.agentsDir, "plain-worker", "");
		withAgentRoot(plain.agentsDir, () => {
			const reminder = renderAgentListSectionForTest(getAgentListEntriesForTest(plain.baseCwd));
			assert.doesNotMatch(reminder, /`llm-as-a-verifier: true`: one launch/);
		});
	});

	void it("tells a parent whose hidden children can ask to run long commands with background_command, when the tool is active", () => {
		const { baseCwd, agentsDir } = createAgentRoot();
		writeAgent(agentsDir, "asker", "mode: background\nasync: true");
		writeAgent(agentsDir, "silent", "mode: background\nasync: true\nmessage-to: none");

		withAgentRoot(agentsDir, () => {
			const entries = getAgentListEntriesForTest(baseCwd);

			const rule =
				/\n- A subagent's message reaches you only after your whole tool batch returns\. While a subagent that can ask you runs, start a command expected to take over a minute with background_command, do only independent work meanwhile, and rely on its result only after its exit message \(exit status and log\) arrives\.\n/;

			assert.match(renderAgentListSectionForTest(entries, { messaging: true, backgroundCommand: true }), rule);
			assert.doesNotMatch(
				renderAgentListSectionForTest(entries, { messaging: true }),
				/background_command/,
				"the tool is not active (denied, or orchestrator mode)",
			);
			assert.doesNotMatch(
				renderAgentListSectionForTest(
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
		writeAgent(agentsDir, "verifier", "mode: background\nasync: true\nllm-as-a-verifier: true");

		withAgentRoot(agentsDir, () => {
			const entries = getAgentListEntriesForTest(baseCwd);

			assert.match(
				renderAgentListSectionForTest(entries, { messaging: true }),
				/\n- For a back-and-forth with a hidden_process subagent while it runs, brief it to ask each step with subagent_message kind question and wait with subagent_wait_answer; answer with reply_to\. A resume per turn restarts it\. These agents cannot ask you: `no-parent`, `no-wait`, `silent`, `verifier`\.\n/,
			);
			assert.doesNotMatch(
				renderAgentListSectionForTest(
					entries.filter((entry) => entry.name !== "asker"),
					{ messaging: true },
				),
				/back-and-forth/,
				"no listed agent can ask",
			);
		});
	});
});
