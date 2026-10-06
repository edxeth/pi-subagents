import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { getPreparedSessionLaunchArgsForTest } from "../../src/testing/test-helpers.ts";
import { assert, describe, it } from "../support/index.ts";

void describe("getPreparedSessionLaunchArgsForTest", () => {
	void it("wraps bare agent defaults with the default child session file", () => {
		const agentDefs: AgentDefaults = {};

		assert.deepEqual(getPreparedSessionLaunchArgsForTest(agentDefs), ["--session", "child.jsonl"]);
	});

	void it("accepts null agent defaults", () => {
		assert.deepEqual(getPreparedSessionLaunchArgsForTest(null), ["--session", "child.jsonl"]);
	});

	void it("adds the no-session flag for noSession agents", () => {
		const agentDefs: AgentDefaults = { noSession: true };

		assert.deepEqual(getPreparedSessionLaunchArgsForTest(agentDefs), ["--session", "child.jsonl", "--no-session"]);
	});

	void it("propagates the session title as the child --name argument", () => {
		const agentDefs: AgentDefaults = {};

		assert.deepEqual(getPreparedSessionLaunchArgsForTest({ agentDefs, subagentSessionFile: "kid.jsonl", sessionTitle: "Kid task" }), [
			"--session",
			"kid.jsonl",
			"--name",
			"Kid task",
		]);
	});
});
