import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { buildPersistedSubagentLaunchMetadata } from "../../src/launch/launch-metadata.ts";
import { getBaseSubagentEnvVars } from "../../src/launch/prep.ts";
import { getSkillVisibilitySpec } from "../../src/launch/skill-visibility.ts";
import { PI_SUBAGENT_REPLY_DEADLINE, replyDeadlineMs } from "../../src/runtime/reply-deadline.ts";
import { buildResumeEnvVars } from "../../src/runtime/resume-env.ts";
import type { StoredSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import { buildResumeSpawnEnv } from "../../src/spawn/policy.ts";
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
import { resetSubagentStateForTest } from "../support/project.ts";

/**
 * The reply deadline of a child's question (ADR 0006, "Questions"; ticket
 * 14): the agent file's `reply-deadline` in whole seconds, 600 s when unset.
 * The launch passes it in `PI_SUBAGENT_REPLY_DEADLINE` and records it in the
 * launch metadata, so a resume waits as long as the launch did.
 */

function loadDefinition(frontmatter: string) {
	const dir = createTestDir();
	const configDir = join(dir, "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(join(configDir, "agents", "tester.md"), `---\nname: tester\n${frontmatter}\n---\n\nTester body.`);
	process.env.PI_CODING_AGENT_DIR = configDir;

	return loadAgentDefaultsForTest("tester");
}

function launchEnv(agentDefs: AgentDefaults | null) {
	return getBaseSubagentEnvVars(
		{
			agentDefs,
			denySet: new Set<string>(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: "/s/parent.jsonl",
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(undefined) },
		},
		{ agent: "worker", name: "child", title: "Child task", task: "Task" },
		() => "lineage-only",
	);
}

function launchMetadata(agentDefs: AgentDefaults | null) {
	return buildPersistedSubagentLaunchMetadata(
		buildPreparedLaunch({ agentDefs }),
		{ name: "child", task: "t", title: "T", agent: "worker" },
		"background",
		"lineage-only",
		false,
	);
}

function resumeEnv(first: StoredSubagentLaunchMetadata | undefined) {
	return buildResumeEnvVars({
		sessionFile: "/s/child.jsonl",
		name: "child",
		invocationMetadata: first,
		launchMetadata: first,
		savedExtensions: undefined,
		resumeSpawnEnv: buildResumeSpawnEnv(undefined, 0, null),
		previousTimeout: null,
		resumedAgent: "worker",
		resumedAutoExit: false,
		parentSessionFile: "/s/parent.jsonl",
	}).envVars;
}

void describe("reply-deadline (ADR 0006, Questions; ticket 14)", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("reads reply-deadline in whole seconds, and leaves it unset when the agent sets none", () => {
		assert.equal(loadDefinition("reply-deadline: 90")?.replyDeadline, 90);
		assert.equal(loadDefinition("model: provider/model")?.replyDeadline, undefined);
	});

	void it("rejects a malformed reply-deadline instead of taking the default", () => {
		for (const bad of ["0", "-30", "30s", "5m", "1.5", "", "none"]) {
			assert.throws(() => loadDefinition(`reply-deadline: ${bad}`), /reply-deadline must be a positive safe integer/);
		}
	});

	void it("passes the agent's deadline to the child, and a blank value when it sets none", () => {
		assert.equal(launchEnv({ replyDeadline: 90 })[PI_SUBAGENT_REPLY_DEADLINE], "90");
		// Always set, so a child never inherits its parent's own deadline.
		assert.equal(launchEnv({})[PI_SUBAGENT_REPLY_DEADLINE], "");
		assert.equal(launchEnv(null)[PI_SUBAGENT_REPLY_DEADLINE], "");
	});

	void it("records the deadline in the launch metadata and resumes with it", () => {
		assert.equal(launchMetadata({ replyDeadline: 90 }).replyDeadline, 90);
		assert.equal("replyDeadline" in launchMetadata({}), false);
		assert.equal(resumeEnv({ version: 1, mode: "background", replyDeadline: 90 })[PI_SUBAGENT_REPLY_DEADLINE], "90");
		assert.equal(resumeEnv({ version: 1, mode: "background" })[PI_SUBAGENT_REPLY_DEADLINE], "");
	});

	void it("gives the child the agent's deadline, 600 s when blank or unset, and refuses a broken value", () => {
		assert.equal(replyDeadlineMs({ [PI_SUBAGENT_REPLY_DEADLINE]: "90" }), 90_000);
		assert.equal(replyDeadlineMs({ [PI_SUBAGENT_REPLY_DEADLINE]: "" }), 600_000);
		assert.equal(replyDeadlineMs({}), 600_000);

		for (const bad of ["0", "-1", "1.5", "5m"]) {
			assert.throws(
				() => replyDeadlineMs({ [PI_SUBAGENT_REPLY_DEADLINE]: bad }),
				/PI_SUBAGENT_REPLY_DEADLINE must be a positive whole number of seconds/,
			);
		}
	});
});
