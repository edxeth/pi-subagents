import type { AgentDefaults } from "../../agents/definitions.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { sessionLaunchArgsFor } from "../../../test/support/launch-plans.ts";

void describe("getPreparedSessionLaunchArgs", () => {
	void it("accepts null agent defaults", () => {
		assert.deepEqual(sessionLaunchArgsFor(null), ["--session", "child.jsonl"]);
	});

	void it("propagates the session title as the child --name argument", () => {
		const agentDefs: AgentDefaults = {};

		assert.deepEqual(sessionLaunchArgsFor({ agentDefs, subagentSessionFile: "kid.jsonl", sessionTitle: "Kid task" }), [
			"--session",
			"kid.jsonl",
			"--name",
			"Kid task",
		]);
	});
});
