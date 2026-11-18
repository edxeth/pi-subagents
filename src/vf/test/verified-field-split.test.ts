import { afterEach } from "node:test";
import {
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
	renderAgentListReminderForTest,
	resetSubagentStateForTest,
} from "../../../test/support/project.ts";
import { VERIFIER_CANDIDATES_ENV_VAR } from "../criteria.ts";

function loadDefinition(frontmatter: string) {
	const dir = createTestDir();
	const configDir = join(dir, "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(join(configDir, "agents", "tester.md"), `---\nname: tester\n${frontmatter}\n---\n\nTester body.`);
	process.env.PI_CODING_AGENT_DIR = configDir;

	return loadAgentDefaultsForTest("tester");
}

function writeRosterAgent(frontmatter: string): void {
	const dir = createTestDir();
	const configDir = join(dir, "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = configDir;
	writeFileSync(
		join(configDir, "agents", "tester.md"),
		`---\nname: tester\ndescription: Does verified work\n${frontmatter}\n---\n\nTester body.`,
	);
}

function rosterTesterBlock(): string {
	const entries = getAgentListEntriesForTest("/tmp");
	const reminder = renderAgentListReminderForTest(entries);

	return reminder.match(/- `tester`: Do(?:.|\n)*?(?=\n\n- `|<\/subagent-roster>)/)?.[0] ?? "";
}

void describe("llm-as-a-verifier field split (candidates/model/criteria)", () => {
	afterEach(() => {
		delete process.env[VERIFIER_CANDIDATES_ENV_VAR];
		resetSubagentStateForTest();
	});

	void it("parses an explicit candidate count >= 2 on its own sibling field", () => {
		assert.equal(
			loadDefinition("llm-as-a-verifier: true\nllm-as-a-verifier-candidates: 2")?.llmAsVerifierCandidates,
			2,
		);
		assert.equal(loadDefinition("llm-as-a-verifier-candidates: 5")?.llmAsVerifierCandidates, 5);
	});

	void it("rejects candidate counts below 2 or not plain integers", () => {
		for (const bad of ["1", "0", "-2", "2.5", "three", ""]) {
			assert.throws(
				() => loadDefinition(`llm-as-a-verifier-candidates: ${bad}`),
				/llm-as-a-verifier-candidates must be an integer >= 2/,
			);
		}
	});

	void it("canonicalizes a valid model override and rejects unparseable refs at load", () => {
		assert.equal(
			loadDefinition("llm-as-a-verifier-model: deepseek/deepseek-v4-flash:high")?.llmAsVerifierModel,
			"deepseek/deepseek-v4-flash:high",
		);
		assert.equal(loadDefinition("llm-as-a-verifier-model: deepseek-v4-flash")?.llmAsVerifierModel, "deepseek-v4-flash");
		// Colon tags and a slash inside the model id belong to the model id.
		assert.equal(loadDefinition("llm-as-a-verifier-model: ollama/qwen3:32b")?.llmAsVerifierModel, "ollama/qwen3:32b");
		assert.equal(
			loadDefinition("llm-as-a-verifier-model: vllm/Qwen/Qwen3-32B:high")?.llmAsVerifierModel,
			"vllm/Qwen/Qwen3-32B:high",
		);

		for (const bad of ["deepseek/", "/model", "provider/model:medium", "provider/model:", ""]) {
			assert.throws(() => loadDefinition(`llm-as-a-verifier-model: ${bad}`), /llm-as-a-verifier-model/);
		}
	});

	void it("stores the criteria value verbatim and rejects an empty one", () => {
		assert.equal(loadDefinition("llm-as-a-verifier-criteria: research")?.llmAsVerifierCriteria, "research");
		assert.equal(loadDefinition("llm-as-a-verifier-criteria: /abs/rubric.md")?.llmAsVerifierCriteria, "/abs/rubric.md");
		assert.throws(() => loadDefinition("llm-as-a-verifier-criteria:"), /llm-as-a-verifier-criteria/);
	});

	void it("keeps the boolean and the siblings independent", () => {
		const both = loadDefinition(
			[
				"llm-as-a-verifier: true",
				"llm-as-a-verifier-candidates: 4",
				"llm-as-a-verifier-model: deepseek/deepseek-v4-flash",
				"llm-as-a-verifier-criteria: code-change",
			].join("\n"),
		);

		assert.equal(both?.llmAsVerifier, true);
		assert.equal(both?.llmAsVerifierCandidates, 4);
		assert.equal(both?.llmAsVerifierModel, "deepseek/deepseek-v4-flash");
		assert.equal(both?.llmAsVerifierCriteria, "code-change");
	});

	void it("renders the resolved candidate count in the roster line", () => {
		writeRosterAgent("llm-as-a-verifier: true\nllm-as-a-verifier-candidates: 5");
		assert.match(rosterTesterBlock(), /llm-as-a-verifier: true \(5 attempts\)/);

		writeRosterAgent("llm-as-a-verifier: true");
		assert.match(rosterTesterBlock(), /llm-as-a-verifier: true \(3 attempts\)/);

		process.env[VERIFIER_CANDIDATES_ENV_VAR] = "4";
		assert.match(rosterTesterBlock(), /llm-as-a-verifier: true \(4 attempts\)/);

		process.env[VERIFIER_CANDIDATES_ENV_VAR] = "1";
		const block = rosterTesterBlock();
		assert.match(block, /llm-as-a-verifier: true \(/);
		assert.match(block, new RegExp(VERIFIER_CANDIDATES_ENV_VAR));
	});
});
