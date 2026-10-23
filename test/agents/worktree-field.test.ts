import { resolveSubagentWorktree } from "../../src/launch/policy.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	resetSubagentStateForTest,
	writeFileSync,
} from "../support/index.ts";

function loadDefinition(frontmatter: string) {
	const configDir = join(createTestDir(), "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(join(configDir, "agents", "tester.md"), `---\nname: tester\n${frontmatter}\n---\n\nTester body.`);
	process.env.PI_CODING_AGENT_DIR = configDir;

	return loadAgentDefaultsForTest("tester");
}

void describe("worktree field", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("parses only the literals true and false; anything else stays unset", () => {
		assert.equal(loadDefinition("worktree: true")?.worktree, true);
		assert.equal(loadDefinition("worktree: false")?.worktree, false);
		assert.equal(loadDefinition("model: provider/model")?.worktree, undefined);

		for (const unrecognized of ["yes", "1", "True", "flase", "on"]) {
			assert.equal(loadDefinition(`worktree: ${unrecognized}`)?.worktree, undefined, unrecognized);
		}
	});

	void it("uses the field when present and PI_SUBAGENT_WORKTREE=1 only for agents without it", () => {
		const on = { PI_SUBAGENT_WORKTREE: "1" };
		const off = {};

		assert.equal(resolveSubagentWorktree({ worktree: true }, off), "agent");
		assert.equal(resolveSubagentWorktree({ worktree: true }, on), "agent");
		assert.equal(resolveSubagentWorktree({ worktree: false }, on), "off", "worktree: false opts out of the default");
		assert.equal(resolveSubagentWorktree({}, on), "global-default");
		assert.equal(resolveSubagentWorktree(null, on), "global-default");
		assert.equal(resolveSubagentWorktree({}, off), "off");
	});

	void it("turns the default on only for exactly 1", () => {
		for (const value of ["true", "yes", "0", "", " 1", "1 ", "01"]) {
			assert.equal(resolveSubagentWorktree({}, { PI_SUBAGENT_WORKTREE: value }), "off", JSON.stringify(value));
		}
	});

	void it("ignores the field and the default for llm-as-a-verifier agents", () => {
		const on = { PI_SUBAGENT_WORKTREE: "1" };

		assert.equal(resolveSubagentWorktree({ llmAsVerifier: true, worktree: true }, on), "off");
		assert.equal(resolveSubagentWorktree({ llmAsVerifier: true }, on), "off");
		assert.equal(resolveSubagentWorktree({ llmAsVerifier: false }, on), "global-default");
	});
});
