import { getLaunchError } from "../subagent-tools.ts";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { isolateAmbientSpawnGrant, withoutAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

const validChild = {
	name: "auth-scout",
	title: "Auth flow scout",
	task: "Scout the auth flow",
	agent: "worker-a",
};

const spawnableDefs: AgentDefaults = { spawning: true };

void describe("getLaunchError", () => {
	void it("passes a fully valid launch in a root-like environment", () => {
		withoutAmbientSpawnGrant(() => {
			assert.equal(getLaunchError(validChild, spawnableDefs, undefined), null);
		});
	});

	void it("rejects a missing or malformed name before anything else", () => {
		withoutAmbientSpawnGrant(() => {
			const missingName = getLaunchError({ ...validChild, name: undefined }, spawnableDefs, undefined);

			assert.match(missingName ?? "", /name is required/);

			const padded = getLaunchError({ ...validChild, name: " auth-scout " }, spawnableDefs, undefined);

			assert.match(padded ?? "", /surrounding whitespace/);

			const upper = getLaunchError({ ...validChild, name: "Auth Scout" }, spawnableDefs, undefined);

			assert.match(upper ?? "", /lower-kebab/);

			const tooLong = getLaunchError({ ...validChild, name: "a".repeat(33) }, spawnableDefs, undefined);

			assert.match(tooLong ?? "", /is too long/);
		});
	});

	void it("rejects a blank title", () => {
		withoutAmbientSpawnGrant(() => {
			const error = getLaunchError({ ...validChild, title: "   " }, spawnableDefs, undefined);

			assert.match(error ?? "", /title is required/);
		});
	});

	void it("requires a named agent", () => {
		withoutAmbientSpawnGrant(() => {
			const { agent: _agent, ...withoutAgent } = validChild;
			const error = getLaunchError(withoutAgent, spawnableDefs, undefined);

			assert.equal(error, "Error: agent is required for subagent launches.");
		});
	});

	void it("reports an unknown agent definition", () => {
		withoutAmbientSpawnGrant(() => {
			const error = getLaunchError(validChild, null, undefined);

			assert.match(error ?? "", /agent "worker-a" was not found/);
		});
	});

	void it("rejects an agent whose tools list mixes names with +name/-name entries", () => {
		withoutAmbientSpawnGrant(() => {
			const error = getLaunchError(validChild, { ...spawnableDefs, tools: "read, +codemode" }, undefined);

			assert.match(error ?? "", /mixes tool names with \+name\/-name entries/);
			assert.equal(getLaunchError(validChild, { ...spawnableDefs, tools: "+codemode" }, undefined), null);
		});
	});

	void it("refuses a child spawning another child of its own kind", () => {
		withoutAmbientSpawnGrant(() => {
			const error = getLaunchError(validChild, spawnableDefs, "worker-a");

			assert.equal(
				error,
				"You are the worker-a agent — do not start another worker-a. You were spawned to do this work yourself. Complete the task directly.",
			);
		});
	});

	void it("reports the spawn whitelist before the child runs", () => {
		withoutAmbientSpawnGrant(() => {
			process.env.PI_SUBAGENT_SPAWNABLE = "other-scope";
			const error = getLaunchError(validChild, spawnableDefs, undefined);

			assert.equal(error, 'Error: Spawn whitelist does not include target agent "worker-a".');
			delete process.env.PI_SUBAGENT_SPAWNABLE;
		});
	});

	void it("checks required fields before the agent requirement", () => {
		withoutAmbientSpawnGrant(() => {
			// No name and no agent: the name error must win.
			const error = getLaunchError({ title: "Some title", task: "work" }, null, undefined);

			assert.match(error ?? "", /name is required/);
			assert.doesNotMatch(error ?? "", /agent is required/);
		});
	});

	void it("checks the agent requirement before the self-spawn guard", () => {
		withoutAmbientSpawnGrant(() => {
			// Unknown definition and self-spawn at once: the definition error must win.
			const error = getLaunchError(validChild, null, "worker-a");

			assert.match(error ?? "", /was not found/);
			assert.doesNotMatch(error ?? "", /do not start another/);
		});
	});

	void it("checks the self-spawn guard before the spawn policy", () => {
		withoutAmbientSpawnGrant(() => {
			// Self-spawn with a denied whitelist: the self-spawn message must win.
			process.env.PI_SUBAGENT_SPAWNABLE = "other-scope";
			const error = getLaunchError(validChild, spawnableDefs, "worker-a");

			assert.match(error ?? "", /do not start another worker-a/);
			delete process.env.PI_SUBAGENT_SPAWNABLE;
		});
	});
});
