import { getBaseSubagentEnvVars } from "../../src/launch/prep.ts";
import { getSkillVisibilitySpec } from "../../src/launch/skill-visibility.ts";
import { buildResumeEnvVars } from "../../src/runtime/resume-env.ts";
import { buildResumeSpawnEnv } from "../../src/spawn/policy.ts";
import { assert, describe, it } from "../support/index.ts";

/** Launch env for a child of a parent whose session file is `parentSessionFile`. */
function launchEnv(parentSessionFile: string | null, sessionMode: "standalone" | "lineage-only") {
	return getBaseSubagentEnvVars(
		{
			agentDefs: null,
			denySet: new Set<string>(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: parentSessionFile,
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(undefined) },
		},
		{ agent: "tester", name: "child", title: "Child task", task: "Task" },
		() => sessionMode,
	);
}

function resumeEnv(parentSessionFile: string | undefined) {
	return buildResumeEnvVars({
		sessionFile: "/s/child.jsonl",
		name: "child",
		invocationMetadata: undefined,
		launchMetadata: undefined,
		savedExtensions: undefined,
		resumeSpawnEnv: buildResumeSpawnEnv(undefined, 0, null),
		previousTimeout: null,
		resumedAgent: "tester",
		resumedAutoExit: false,
		parentSessionFile,
	}).envVars;
}

void describe("the parent's inbox in a child's environment (ADR 0006, Parent inbox)", () => {
	void it("names the launching parent's inbox in every session mode, standalone included", () => {
		assert.equal(launchEnv("/s/parent.jsonl", "lineage-only").PI_SUBAGENT_PARENT_INBOX, "/s/parent.jsonl.inbox");
		assert.equal(launchEnv("/s/parent.jsonl", "standalone").PI_SUBAGENT_PARENT_INBOX, "/s/parent.jsonl.inbox");
	});

	void it("names the resuming session's inbox on resume", () => {
		assert.equal(resumeEnv("/s/resumer.jsonl").PI_SUBAGENT_PARENT_INBOX, "/s/resumer.jsonl.inbox");
	});

	void it("is set empty, never inherited, when the parent has no session file", () => {
		// An inherited value would name the grandparent as the parent.
		assert.equal(launchEnv(null, "lineage-only").PI_SUBAGENT_PARENT_INBOX, "");
		assert.equal(resumeEnv(undefined).PI_SUBAGENT_PARENT_INBOX, "");
	});
});
