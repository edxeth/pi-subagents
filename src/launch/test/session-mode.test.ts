import { resolveEffectiveSessionMode, resolveTaskSessionMode } from "../policy.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

void describe("session mode of a launch", () => {
	void it("resolves the task session mode from the no-session gate and its seed mode", () => {
		assert.equal(resolveTaskSessionMode(null), "lineage-only");
		assert.equal(resolveTaskSessionMode({ noSession: true }), "fork");
		assert.equal(resolveTaskSessionMode({ noSession: true, sessionMode: "standalone" }), "standalone");
	});

	void it("prefers the agent's session mode over the lineage default", () => {
		assert.equal(resolveEffectiveSessionMode(null), "lineage-only");
		assert.equal(resolveEffectiveSessionMode({ sessionMode: "fork" }), "fork");
	});
});
