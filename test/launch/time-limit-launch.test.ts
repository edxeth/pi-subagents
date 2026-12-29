import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { buildPersistedSubagentLaunchMetadata } from "../../src/launch/launch-metadata.ts";
import { buildResumeEnvVars } from "../../src/resume/resume-env.ts";
import {
	afterEach,
	assert,
	buildPreparedLaunch,
	createTestDir,
	describe,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	writeFileSync,
} from "../support/index.ts";
import { baseLaunchEnvOf } from "../support/launch-plans.ts";

function loadDefinition(frontmatter: string) {
	const configDir = join(createTestDir(), "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(join(configDir, "agents", "tester.md"), `---\nname: tester\n${frontmatter}\n---\n\nTester body.`);
	process.env.PI_CODING_AGENT_DIR = configDir;

	return loadAgentDefaultsForTest("tester");
}

function resumedEnvOf(agentDefs: AgentDefaults | null) {
	const metadata = buildPersistedSubagentLaunchMetadata(
		buildPreparedLaunch({ agentDefs }),
		{ name: "child", task: "t", title: "T", agent: "tester" },
		"background",
		"lineage-only",
		false,
	);

	return buildResumeEnvVars({
		sessionFile: "/s/child.jsonl",
		name: "child",
		invocationMetadata: metadata,
		launchMetadata: metadata,
		savedExtensions: undefined,
		spawnGrant: { budget: 0, spawnable: [], width: null },
		previousTimeout: null,
		resumedAgent: "tester",
		resumedAutoExit: false,
		parentSessionFile: "/s/parent.jsonl",
	}).envVars;
}

void describe("the policy on a resume after a limit, which the child records itself (ADR 0012)", () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	afterEach(() => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	});

	for (const [policy, value] of [
		["block-resume", "1"],
		["report", ""],
	]) {
		void it(`reaches the child at launch and resume with on-timeout: ${policy}`, () => {
			const agentDefs = loadDefinition(`timeout: 900
on-timeout: ${policy}`);

			assert.equal(baseLaunchEnvOf(agentDefs).PI_SUBAGENT_TIMEOUT_BLOCKS_RESUME, value);
			assert.equal(resumedEnvOf(agentDefs).PI_SUBAGENT_TIMEOUT_BLOCKS_RESUME, value);
		});
	}

	void it("comes from the verdict of the run before for a session without stored launch metadata", () => {
		const { envVars } = buildResumeEnvVars({
			sessionFile: "/s/child.jsonl",
			name: "child",
			invocationMetadata: undefined,
			launchMetadata: undefined,
			savedExtensions: undefined,
			spawnGrant: { budget: 0, spawnable: [], width: null },
			previousTimeout: { kind: "timeout", blocksResume: true, budget: { timeoutSeconds: 900 } },
			resumedAgent: "tester",
			resumedAutoExit: false,
			parentSessionFile: "/s/parent.jsonl",
		});

		assert.equal(envVars.PI_SUBAGENT_TIMEOUT_BLOCKS_RESUME, "1");
	});
});

void describe("the warning before the whole-run limit (ADR 0012, The whole-run limit)", () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	afterEach(() => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	});

	for (const [frontmatter, percent] of [
		["timeout: 900", "80"],
		["timeout: 900\ntimeout-warn-threshold: true", "80"],
		["timeout: 900\ntimeout-warn-threshold: 65%", "65"],
		["timeout: 900\ntimeout-warn-threshold: false", ""],
		["idle-timeout: 180", ""],
		["idle-timeout: 180\ntimeout-warn-threshold: 65%", ""],
	]) {
		void it(`comes at ${percent === "" ? "no share" : `${percent}%`} at launch and resume with ${frontmatter.replace("\n", ", ")}`, () => {
			const agentDefs = loadDefinition(frontmatter);

			assert.equal(baseLaunchEnvOf(agentDefs).PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD, percent);
			assert.equal(resumedEnvOf(agentDefs).PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD, percent);
		});
	}
});
