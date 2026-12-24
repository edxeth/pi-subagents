import { formatMessageRule, parseMessageRule } from "../../src/agents/message-rule-syntax.ts";
import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { buildPersistedSubagentLaunchMetadata } from "../../src/launch/launch-metadata.ts";
import { getBaseSubagentEnvVars } from "../../src/testing/base-launch-env.ts";
import { getSkillVisibilitySpec } from "../../src/launch/skills/skill-visibility.ts";
import { readOwnMessageRules } from "../../src/messaging/message-rules.ts";
import { buildResumeEnvVars } from "../../src/resume/resume-env.ts";
import { mergeResumeInvocationMetadata } from "../../src/resume/resume-invocation.ts";
import type { StoredSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import { buildResumeSpawnEnv } from "../../src/launch/spawn-policy.ts";
import { assert, buildPreparedLaunch, describe, it } from "../support/index.ts";

const WORKER: AgentDefaults = {
	messageTo: parseMessageRule("parent, siblings:reviewer"),
	messageFrom: parseMessageRule("-children"),
};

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

function childRules(env: Record<string, string>) {
	const rules = readOwnMessageRules({ ...env, PI_SUBAGENT_SESSION: "/s/child.jsonl" });

	return { to: formatMessageRule(rules.messageTo), from: formatMessageRule(rules.messageFrom) };
}

void describe("message rules a child launched with (ADR 0006, Identity)", () => {
	void it("passes the agent's rules to the child, and the default when the agent sets none", () => {
		assert.deepEqual(childRules(launchEnv(WORKER)), { to: "parent, siblings:reviewer", from: "-children" });
		assert.deepEqual(childRules(launchEnv(null)), { to: "parent, children", from: "parent, children" });
	});

	void it("always sets both variables, so a child never inherits its parent's own rules", () => {
		const env = launchEnv({});
		assert.equal(env.PI_SUBAGENT_MESSAGE_TO, "parent, children");
		assert.equal(env.PI_SUBAGENT_MESSAGE_FROM, "parent, children");
	});

	void it("records the rules the agent file sets in the launch metadata, and nothing for unset fields", () => {
		const metadata = launchMetadata(WORKER);
		assert.equal(metadata.messageTo, "parent, siblings:reviewer");
		assert.equal(metadata.messageFrom, "-children");

		const plain = launchMetadata({});
		assert.equal("messageTo" in plain, false);
		assert.equal("messageFrom" in plain, false);
	});

	void it("resumes with the launch's rules, and with the default for a launch that recorded none", () => {
		const recorded = { version: 1, mode: "background", messageTo: "none", messageFrom: "all" } as const;

		assert.deepEqual(childRules(resumeEnv(recorded)), { to: "none", from: "all" });
		assert.deepEqual(childRules(resumeEnv({ version: 1, mode: "background" })), {
			to: "parent, children",
			from: "parent, children",
		});
	});

	void it("keeps the first launch record's rules when a later record names others", () => {
		const merged = mergeResumeInvocationMetadata(
			{ version: 1, mode: "background", messageTo: "parent" },
			{ version: 1, mode: "background", messageTo: "all", messageFrom: "all", model: "p/m" },
		);

		assert.equal(merged.messageTo, "parent");
		assert.equal(merged.messageFrom, undefined);
		assert.equal(merged.model, "p/m");
	});
});
