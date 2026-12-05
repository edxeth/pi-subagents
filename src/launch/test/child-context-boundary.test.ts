import { assert, describe, it } from "../../../test/support/index.ts";
import { buildChildContextBoundary } from "../context-boundary.ts";

void describe("child context boundary spawn grants", () => {
	void it("names the allowlist and remaining width when the child holds a budget", () => {
		const text = buildChildContextBoundary({
			name: "worker",
			spawningAllowed: true,
			spawnableAgents: ["worker", "reviewer"],
			spawnBudget: 3,
			spawnWidth: 2,
		});

		assert.ok(
			text.includes(
				"You may launch only these agents: worker, reviewer. Remaining nested launch budget: 3. Max concurrent children: 2.",
			),
			text,
		);
	});

	void it("grants any agent with an unlimited width when no allowlist narrows it", () => {
		const text = buildChildContextBoundary({
			name: "worker",
			spawningAllowed: true,
			spawnableAgents: true,
			spawnBudget: 1,
			spawnWidth: null,
		});

		assert.ok(
			text.includes("You may launch any agent. Remaining nested launch budget: 1. Max concurrent children: unlimited."),
			text,
		);
	});

	void it("shows (none) when the grant exists but no agent is spawnable", () => {
		const text = buildChildContextBoundary({
			name: "worker",
			spawningAllowed: true,
			spawnableAgents: [],
			spawnBudget: 2,
			spawnWidth: null,
		});

		assert.ok(text.includes("You may launch only these agents: (none)."), text);
	});

	void it("omits the grant sentence when the spawn budget is exhausted", () => {
		const text = buildChildContextBoundary({
			name: "worker",
			spawningAllowed: true,
			spawnableAgents: ["worker"],
			spawnBudget: 0,
			spawnWidth: 2,
		});

		assert.ok(!text.includes("You may launch"), text);
		assert.ok(!text.includes("Remaining nested launch budget"), text);
	});

	void it("tells a grantless child not to imitate the parent's spawning", () => {
		const text = buildChildContextBoundary({ name: "worker", spawningAllowed: false });

		assert.ok(
			text.includes(
				"Subagent-launching tools are not available in this child session. " +
					"If prior context shows the parent using such tools, do not imitate that; " +
					"complete your assignment with your available tools.",
			),
			text,
		);
		assert.ok(!text.includes("You may launch"), text);
	});
});
