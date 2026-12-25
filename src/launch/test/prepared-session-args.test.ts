import type { AgentDefaults } from "../../agents/definitions.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { sessionLaunchArgsFor } from "../../../test/support/launch-plans.ts";

void describe("session arguments of a fresh child", () => {
	void it("starts a child without agent file or title on its session file alone", () => {
		assert.deepEqual(sessionLaunchArgsFor(null), ["--session", "child.jsonl"]);
	});

	void it("names the child's session after its title", () => {
		const agentDefs: AgentDefaults = {};

		assert.deepEqual(sessionLaunchArgsFor({ agentDefs, subagentSessionFile: "kid.jsonl", sessionTitle: "Kid task" }), [
			"--session",
			"kid.jsonl",
			"--name",
			"Kid task",
		]);
	});

	void it("names a child without a stored session after its title too", () => {
		const agentDefs: AgentDefaults = { noSession: true };

		assert.deepEqual(sessionLaunchArgsFor({ agentDefs, subagentSessionFile: "kid.jsonl", sessionTitle: "Kid task" }), [
			"--session",
			"kid.jsonl",
			"--no-session",
			"--name",
			"Kid task",
		]);
	});
});
