// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./index.ts";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	ISOLATED_AMBIENT_SPAWN_KEYS,
	isolateAmbientSpawnGrant,
	withoutAmbientSpawnGrant,
} from "./ambient-spawn-grant.ts";

// When this file is the process entry, seed one key of each snapshot shape so
// the end-of-suite assertion proves exact roundtrip of populated, empty and
// absent values in any environment. In the combined test.ts run the ambient
// environment is whatever the process started with; the assertion still pins
// exact equality. Seeding must happen before the hooks take their snapshots.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	process.env.PI_SUBAGENT_AGENT = "ambient-original";
	process.env.PI_SUBAGENT_SPAWN_WIDTH = "";
}

const ambientAtLoad: ReadonlyArray<readonly [string, string | undefined]> = ISOLATED_AMBIENT_SPAWN_KEYS.map(
	(name) => [name, process.env[name]] as const,
);

isolateAmbientSpawnGrant();

void describe("ambient spawn grant isolation", () => {
	// Runs before the root isolation beforeEach clears the keys, so it records
	// the environment this suite inherited — in the combined test.ts run other
	// suites execute first, and this suite's contract is to restore exactly
	// what it was handed, not to police their leaks.
	const inheritedBaseline = new Map<string, string | undefined>();

	before(() => {
		for (const [name] of ambientAtLoad) inheritedBaseline.set(name, process.env[name]);
	});

	void it("gives every test a root-like spawn-grant baseline", () => {
		// A run from inside a subagent exports grants, ceilings, and caller
		// identity; the harness must clear them before each test, so this
		// assertion only holds when the isolation hooks are installed.
		for (const name of ISOLATED_AMBIENT_SPAWN_KEYS) assert.equal(process.env[name], undefined, name);
	});

	void it("restores the exact prior values across a nested test boundary", async (t) => {
		process.env.PI_SUBAGENT_AGENT = "ambient-marker";

		await t.test("the nested test sees the root-like baseline", () => {
			assert.equal(process.env.PI_SUBAGENT_AGENT, undefined);
		});

		// Restore, not blanket deletion: the outer test's value survives the
		// nested boundary, and the ambient environment is restored after the
		// outer test by the harness hooks.
		assert.equal(process.env.PI_SUBAGENT_AGENT, "ambient-marker");
	});

	void it("restores ambient values exactly after the outer teardown of a nested boundary", async (t) => {
		process.env.PI_SUBAGENT_AGENT = "outer-marker";
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "";
		delete process.env.PI_SUBAGENT_SPAWNABLE;

		await t.test("the nested test sees the root-like baseline", () => {
			for (const name of ISOLATED_AMBIENT_SPAWN_KEYS) assert.equal(process.env[name], undefined, name);
		});

		// The inner boundary must restore the outer body's values, not wipe
		// them: the nested test's own snapshot is separate from the outer one.
		assert.equal(process.env.PI_SUBAGENT_AGENT, "outer-marker");
		assert.equal(process.env.PI_SUBAGENT_SPAWN_WIDTH, "");
		assert.equal(process.env.PI_SUBAGENT_SPAWNABLE, undefined);
	});

	// Runs after the final afterEach of this suite: by then every boundary it
	// opened must have been undone exactly, so the inherited environment is
	// fully restored. A leaked value here (the single-snapshot bug left
	// PI_SUBAGENT_AGENT=ambient-marker behind) fails this assertion.
	after(() => {
		for (const [name, value] of inheritedBaseline) {
			assert.equal(process.env[name], value, `${name} must be restored after the suite's outer teardown`);
		}
	});

	void it("scopes the withoutAmbientSpawnGrant clearing to the wrapped statement", () => {
		process.env.PI_SUBAGENT_AGENT = "ambient-marker";

		const observed = withoutAmbientSpawnGrant(() => process.env.PI_SUBAGENT_AGENT);

		assert.equal(observed, undefined);
		assert.equal(process.env.PI_SUBAGENT_AGENT, "ambient-marker");

		delete process.env.PI_SUBAGENT_AGENT;
	});
});
