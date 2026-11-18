import { resolveSubagentWorktree } from "../policy.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import {
	getAgentListEntriesForTest,
	getAgentListSignatureForTest,
	renderAgentListReminderForTest,
	resetSubagentStateForTest,
} from "../../../test/support/project.ts";

function loadDefinition(frontmatter: string) {
	const configDir = join(createTestDir(), "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(join(configDir, "agents", "tester.md"), `---\nname: tester\n${frontmatter}\n---\n\nTester body.`);
	process.env.PI_CODING_AGENT_DIR = configDir;

	return loadAgentDefaultsForTest("tester");
}

/** Write one roster agent per name with the given extra frontmatter, and return the rendered roster. */
function renderRoster(agents: Readonly<Record<string, string>>): string {
	const configDir = join(createTestDir(), "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = configDir;

	for (const [name, extra] of Object.entries(agents)) {
		writeFileSync(
			join(configDir, "agents", `${name}.md`),
			`---\nname: ${name}\ndescription: Does ${name} work\n${extra}---\n\nBody.`,
		);
	}

	return renderAgentListReminderForTest(getAgentListEntriesForTest("/tmp"));
}

/** The roster block of one agent: its entry line up to the next entry or the end of the roster. */
function rosterBlock(roster: string, name: string): string {
	const start = roster.indexOf(`- \`${name}\`:`);
	assert.ok(start >= 0, `the roster lists ${name}`);
	const end = roster.slice(start + 1).search(/\n\n- `|\n<\/subagent-roster>/);

	return roster.slice(start, start + 1 + end);
}

const WORKSPACE_LINE = "  workspace: own_worktree";

const WORKSPACE_RULE =
	"- workspace=own_worktree: the subagent edits its own Git worktree, not your checkout. Its changes reach your checkout only when you, or an agent without this line, run the command in the `## Worktree handoff` block of its result. If no worktree could be made, the launch result says so.";

void describe("worktree field", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("parses the literals true and false and leaves an absent field unset", () => {
		assert.equal(loadDefinition("worktree: true")?.worktree, true);
		assert.equal(loadDefinition("worktree: false")?.worktree, false);
		assert.equal(loadDefinition("model: provider/model")?.worktree, undefined);
	});

	// A typo must not silently turn isolation off (README "Frontmatter reference", row worktree).
	void it("fails to load on any other value, naming the value and the file", () => {
		assert.throws(
			() => loadDefinition("worktree: ture"),
			(error: Error) => /^worktree must be "true" or "false" \(got "ture"\) in .*tester\.md\.$/.test(error.message),
		);

		for (const bad of ["yes", "1", "True", "flase", "on", ""]) {
			assert.throws(
				() => loadDefinition(`worktree: ${bad}`),
				/worktree must be "true" or "false"/,
				JSON.stringify(bad),
			);
		}
	});

	void it("uses the field when present and PI_SUBAGENT_WORKTREE=1 only for agents without it", () => {
		const on = { PI_SUBAGENT_WORKTREE: "1" };
		const off = {};

		assert.equal(resolveSubagentWorktree({ worktree: true }, off), true);
		assert.equal(resolveSubagentWorktree({ worktree: true }, on), true);
		assert.equal(resolveSubagentWorktree({ worktree: false }, on), false, "worktree: false opts out of the default");
		assert.equal(resolveSubagentWorktree({}, on), true);
		assert.equal(resolveSubagentWorktree(null, on), true);
		assert.equal(resolveSubagentWorktree({}, off), false);
	});

	void it("turns the default on only for exactly 1", () => {
		for (const value of ["true", "yes", "0", "", " 1", "1 ", "01"]) {
			assert.equal(resolveSubagentWorktree({}, { PI_SUBAGENT_WORKTREE: value }), false, JSON.stringify(value));
		}
	});

	void it("ignores the field and the default for llm-as-a-verifier agents", () => {
		const on = { PI_SUBAGENT_WORKTREE: "1" };

		assert.equal(resolveSubagentWorktree({ llmAsVerifier: true, worktree: true }, on), false);
		assert.equal(resolveSubagentWorktree({ llmAsVerifier: true }, on), false);
		assert.equal(resolveSubagentWorktree({ llmAsVerifier: false }, on), true);
	});

	void it("shows workspace: own_worktree for every agent whose launches try a worktree or that hands back one", () => {
		const agents = {
			isolated: "worktree: true\n",
			optout: "worktree: false\n",
			unset: "",
			verified: "llm-as-a-verifier: true\n",
		};

		process.env.PI_SUBAGENT_WORKTREE = "1";
		const withDefault = renderRoster(agents);

		for (const name of ["isolated", "unset", "verified"]) {
			assert.ok(rosterBlock(withDefault, name).includes(`\n${WORKSPACE_LINE}`), name);
		}

		assert.ok(!rosterBlock(withDefault, "optout").includes("workspace:"), "worktree: false never gets a worktree");
		assert.ok(withDefault.includes(`\n${WORKSPACE_RULE}\n`), "the rule explains the line");

		delete process.env.PI_SUBAGENT_WORKTREE;
		const withoutDefault = renderRoster(agents);

		assert.ok(!rosterBlock(withoutDefault, "unset").includes("workspace:"), "unset follows PI_SUBAGENT_WORKTREE");
		assert.ok(rosterBlock(withoutDefault, "isolated").includes(`\n${WORKSPACE_LINE}`));
	});

	void it("leaves the line and its rule out of a roster where no agent gets a worktree", () => {
		const roster = renderRoster({ plain: "", optout: "worktree: false\n" });

		assert.doesNotMatch(roster, /workspace/);
	});

	void it("changes the roster signature when an agent's worktree policy changes", () => {
		const configDir = join(createTestDir(), "agent-root");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		writeFileSync(
			join(configDir, "agents", "plain.md"),
			"---\nname: plain\ndescription: Does plain work\n---\n\nBody.",
		);
		const before = getAgentListSignatureForTest(getAgentListEntriesForTest("/tmp"));

		process.env.PI_SUBAGENT_WORKTREE = "1";

		assert.notEqual(getAgentListSignatureForTest(getAgentListEntriesForTest("/tmp")), before);
	});

	// The VF pre-flight needs a repository with a commit; a dirty tree is fine (README "LLM-as-a-verifier").
	void it("tells the parent what an llm-as-a-verifier launch needs from Git", () => {
		const roster = renderRoster({ verified: "llm-as-a-verifier: true\n" });

		assert.match(roster, /It needs a Git repository with at least one commit, or the launch fails at once\./);
	});
});
