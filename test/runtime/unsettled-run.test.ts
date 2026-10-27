import { trackUnsettledRun } from "../../src/runtime/unsettled-run.ts";
import { assert, describe, ExtensionRecorder, extensionContext, it } from "../support/index.ts";

/**
 * The run state `src/runtime/unsettled-run.ts` keeps across `/reload`: Pi
 * runs the replaced runtime's handlers for a settle that was in flight during
 * the reload, so the state is shared and the replaced runtime is fenced. Each
 * recorder below is one extension runtime of the same process.
 */
void describe("an unsettled run across /reload", () => {
	void it("stays unsettled across a reload until the replaced runtime's settle handler runs", () => {
		const ctx = extensionContext();
		const first = new ExtensionRecorder();
		const firstRun = trackUnsettledRun(first);
		first.emit({ type: "session_start", reason: "startup" }, ctx);
		first.emit({ type: "agent_start" }, ctx);
		first.emit({ type: "session_shutdown", reason: "reload" }, ctx);

		const reloaded = new ExtensionRecorder();
		const reloadedRun = trackUnsettledRun(reloaded);
		reloaded.emit({ type: "session_start", reason: "reload" }, ctx);

		assert.equal(reloadedRun.unsettled(), true, "the reloaded runtime sees the run the replaced one started");
		assert.equal(firstRun.current(), false, "the replaced runtime is fenced from its shutdown on");
		assert.equal(reloadedRun.current(), true);

		// The settle that was in flight during the reload: Pi runs the replaced runtime's handler.
		first.emit({ type: "agent_settled", aborted: true }, ctx);
		assert.equal(reloadedRun.unsettled(), false);
	});

	void it("starts settled in a session that is not a reload", () => {
		const ctx = extensionContext();
		const first = new ExtensionRecorder();
		trackUnsettledRun(first);
		first.emit({ type: "session_start", reason: "startup" }, ctx);
		first.emit({ type: "agent_start" }, ctx);
		first.emit({ type: "session_shutdown", reason: "new" }, ctx);

		const next = new ExtensionRecorder();
		const nextRun = trackUnsettledRun(next);
		assert.equal(nextRun.current(), false, "not current before its session starts");
		next.emit({ type: "session_start", reason: "new" }, ctx);

		assert.equal(nextRun.unsettled(), false, "another session has no run in flight");
	});
});
