import { type AgentSettledEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { trackUnsettledRun, type UnsettledRunSlot } from "../unsettled-run.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

/**
 * The run gate `src/runtime/unsettled-run.ts` keeps per consumer across
 * `/reload`: Pi runs the replaced runtime's handlers for a settle that was in
 * flight during the reload, so the gate lives in the consumer's slot and the
 * replaced runtime is fenced. Each recorder below is one extension runtime of
 * the same process.
 */

/** A consumer's slot with a stop latch, as the alerts and the receiver keep one. */
type ConsumerSlot = UnsettledRunSlot & { stopped?: boolean };

function latch(slot: ConsumerSlot) {
	return (event: AgentSettledEvent) => {
		slot.stopped = event.aborted;
	};
}

void describe("an unsettled run across /reload", () => {
	void it("stays unsettled across a reload until the replaced runtime's settle handler runs", () => {
		const ctx = extensionContext();
		const slot: ConsumerSlot = {};
		const first = new ExtensionRecorder();
		const firstRun = trackUnsettledRun(first, slot, latch(slot));
		first.emit({ type: "session_start", reason: "startup" }, ctx);
		first.emit({ type: "agent_start" }, ctx);
		first.emit({ type: "session_shutdown", reason: "reload" }, ctx);

		const reloaded = new ExtensionRecorder();
		const reloadedRun = trackUnsettledRun(reloaded, slot, latch(slot));
		reloaded.emit({ type: "session_start", reason: "reload" }, ctx);

		assert.equal(reloadedRun.unsettled(), true, "the reloaded runtime sees the run the replaced one started");
		assert.equal(firstRun.current(), false, "the replaced runtime is fenced from its shutdown on");
		assert.equal(reloadedRun.current(), true);

		// The settle that was in flight during the reload: Pi runs the replaced runtime's handler.
		first.emit({ type: "agent_settled", aborted: true }, ctx);
		assert.equal(reloadedRun.unsettled(), false);
		assert.equal(slot.stopped, true, "the replaced runtime's settle set the latch");
	});

	void it("starts settled in a session that is not a reload", () => {
		const ctx = extensionContext();
		const slot: ConsumerSlot = {};
		const first = new ExtensionRecorder();
		trackUnsettledRun(first, slot, latch(slot));
		first.emit({ type: "session_start", reason: "startup" }, ctx);
		first.emit({ type: "agent_start" }, ctx);
		first.emit({ type: "session_shutdown", reason: "new" }, ctx);

		const next = new ExtensionRecorder();
		const nextRun = trackUnsettledRun(next, slot, latch(slot));
		assert.equal(nextRun.current(), false, "not current before its session starts");
		next.emit({ type: "session_start", reason: "new" }, ctx);

		assert.equal(nextRun.unsettled(), false, "another session has no run in flight");
	});
});

void describe("an unsettled run with two sessions in one process", () => {
	// The SDK, and the single-process tests, can host two sessions (a parent and its child) in one process; each
	// keeps its own gate in the consumer's slot.
	void it("keeps one session's gate when another session starts or settles in the same process", () => {
		const slot: ConsumerSlot = {};
		const parentCtx = extensionContext({ sessionManager: SessionManager.inMemory() });
		const childCtx = extensionContext({ sessionManager: SessionManager.inMemory() });
		const parent = new ExtensionRecorder();
		const child = new ExtensionRecorder();
		const parentRun = trackUnsettledRun(parent, slot, latch(slot));
		const childRun = trackUnsettledRun(child, slot, latch(slot));

		parent.emit({ type: "session_start", reason: "startup" }, parentCtx);
		parent.emit({ type: "agent_start" }, parentCtx);
		child.emit({ type: "session_start", reason: "startup" }, childCtx);

		assert.equal(parentRun.unsettled(), true, "another session's start does not open the parent's gate");
		assert.equal(childRun.unsettled(), false);

		child.emit({ type: "agent_start" }, childCtx);
		child.emit({ type: "agent_settled", aborted: false }, childCtx);
		assert.equal(parentRun.unsettled(), true, "nor does another session's settle");

		parent.emit({ type: "agent_settled", aborted: false }, parentCtx);
		assert.equal(parentRun.unsettled(), false);
	});
});

void describe("an unsettled run with two consumers", () => {
	void it("opens each consumer's gate only at that consumer's settle, with its latch already set", () => {
		const ctx = extensionContext();
		// Two extensions: Pi delivers the settle to them one by one, so the first may see it long before the second.
		const receiverSide = new ExtensionRecorder();
		const alertSide = new ExtensionRecorder();
		const receiverSlot: ConsumerSlot = {};
		const alertSlot: ConsumerSlot = {};
		let alertGateSeenOpenWithoutLatch = false;

		const receiverRun = trackUnsettledRun(receiverSide, receiverSlot, latch(receiverSlot));

		const alertRun = trackUnsettledRun(alertSide, alertSlot, (event) => {
			// The callback runs before the gate opens.
			if (!alertRun.unsettled()) alertGateSeenOpenWithoutLatch = true;
			alertSlot.stopped = event.aborted;
		});

		for (const side of [receiverSide, alertSide]) {
			side.emit({ type: "session_start", reason: "startup" }, ctx);
			side.emit({ type: "agent_start" }, ctx);
		}

		receiverSide.emit({ type: "agent_settled", aborted: true }, ctx);
		assert.equal(receiverRun.unsettled(), false);
		assert.equal(alertRun.unsettled(), true, "the alerts stay gated until their own settle");
		assert.equal(alertSlot.stopped, undefined, "and have not seen the abort yet");

		alertSide.emit({ type: "agent_settled", aborted: true }, ctx);
		assert.equal(alertRun.unsettled(), false);
		assert.equal(alertSlot.stopped, true);
		assert.equal(alertGateSeenOpenWithoutLatch, false);
	});
});
