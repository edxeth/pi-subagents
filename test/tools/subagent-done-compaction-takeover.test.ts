import { mock } from "node:test";
import type { SessionCompactFailedEvent } from "@earendil-works/pi-coding-agent";
import { assert, describe, it } from "../support/index.ts";
import { commandContext } from "../support/extension-context.ts";
import {
	assertNoExit,
	cleanupRecoveryChild,
	loadRecoveryChild,
	readExit,
	type RecoveryChild,
} from "../support/recovery-child.ts";
import { assistantMessage } from "./agent-loop-messages.ts";
import {
	agentEndEvent,
	agentStartEvent,
	inputEvent,
	sessionBeforeCompactEvent,
	sessionShutdownEvent,
} from "./extension-events.ts";

// Ticket 23: Escape while Pi's overflow compaction runs calls Pi's abortCompaction() only, so the run ends with
// session_compact_failed(aborted) and agent_settled(aborted: false), never an aborted agent_end or agent_settled.
// README "Child lifecycle" (auto-exit): after an Escape the child warns the operator and stays open until
// /auto-exit re-arms it; background children are unaffected. Pi gives no abort source, so every abort of that
// signal while the recovery waits counts as the operator's in a pane. Pi-native overflow recovery fails 180 s
// after the error when no compaction starts, and 180 s after a retried overflow compaction starts.
const contextOverflowMessage = "Your input exceeds the context window of this model";

const NATIVE_RECOVERY_WINDOW_MS = 180_000;

const PAST_BOTH_RECOVERY_WINDOWS_MS = 400_000;

const AUTO_EXIT_STATUS_KEY = "pi-subagent-auto-exit";

function withFakeTimers(interactive: boolean, body: (h: RecoveryChild) => Promise<void> | void) {
	return async () => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
		const h = loadRecoveryChild({ interactive });

		try {
			await body(h);
		} finally {
			cleanupRecoveryChild(h.dir);
			mock.timers.reset();
		}
	};
}

/** Pi's event for an overflow compaction that ended without a summary; `aborted` covers an extension's cancel too. */
function overflowCompactionFailed(): SessionCompactFailedEvent {
	return { type: "session_compact_failed", reason: "overflow", aborted: true, willRetry: false, fromExtension: false };
}

/** The operator's prompt ends on a context overflow, and Pi starts its retried overflow compaction. */
function overflowThenCompaction(h: RecoveryChild, signal: AbortSignal) {
	h.emit(agentStartEvent(), h.ctx);
	h.emit(agentEndEvent([assistantMessage("error", contextOverflowMessage)]), h.ctx);
	h.emit(sessionBeforeCompactEvent(signal), h.ctx);
}

/** What Pi emits after the compaction's signal aborted: the failed compaction, then a settlement that is not aborted. */
function compactionAbortedRunSettles(h: RecoveryChild) {
	h.emit(overflowCompactionFailed(), h.ctx);
	h.emit({ type: "agent_settled", aborted: false }, h.ctx);
}

/** Escape during the active overflow compaction, as the real TUI orders it. */
function escapeDuringCompaction(h: RecoveryChild) {
	const compaction = new AbortController();
	overflowThenCompaction(h, compaction.signal);
	compaction.abort();
	compactionAbortedRunSettles(h);
	mock.timers.tick(0);
}

function takeoverStatusShown(h: RecoveryChild) {
	return h.statusUpdates.some((update) => update.key === AUTO_EXIT_STATUS_KEY && update.text);
}

function assertTakenOver(h: RecoveryChild) {
	assert.equal(h.shutdowns, 0, "the pane stays open");
	assertNoExit(h);
	assert.deepEqual(h.sentMessages, [], "no autonomous nudge");
	assert.deepEqual(
		h.statusUpdates.findLast((update) => update.key === AUTO_EXIT_STATUS_KEY)?.text,
		"Auto-exit disabled — close manually or /auto-exit to re-enable",
	);
}

void describe("subagent-done.ts aborted overflow compaction (ticket 23)", () => {
	void describe("interactive pane: operator takeover", () => {
		void it(
			"stays open with auto-exit disabled, past both recovery windows",
			withFakeTimers(true, (h) => {
				escapeDuringCompaction(h);
				assertTakenOver(h);

				mock.timers.tick(PAST_BOTH_RECOVERY_WINDOWS_MS);
				mock.timers.tick(0);
				assertTakenOver(h);
			}),
		);

		void it(
			"takes over a signal that is already aborted when the compaction reaches the child",
			withFakeTimers(true, (h) => {
				const compaction = new AbortController();
				compaction.abort();
				overflowThenCompaction(h, compaction.signal);
				compactionAbortedRunSettles(h);
				mock.timers.tick(0);
				assertTakenOver(h);

				mock.timers.tick(PAST_BOTH_RECOVERY_WINDOWS_MS);
				mock.timers.tick(0);
				assertTakenOver(h);
			}),
		);

		void it(
			"reports the unrecovered overflow when the operator quits without a successful turn",
			withFakeTimers(true, (h) => {
				escapeDuringCompaction(h);
				assertTakenOver(h);

				h.emit(sessionShutdownEvent(), h.ctx);
				const exit = readExit(h);
				assert.equal(exit.type, "error");
				assert.equal(exit.errorMessage, contextOverflowMessage);
			}),
		);

		void it(
			"reports done when the operator quits after a successful turn",
			withFakeTimers(true, (h) => {
				escapeDuringCompaction(h);
				h.emit(inputEvent(undefined), h.ctx);
				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);
				assertTakenOver(h);

				h.emit(sessionShutdownEvent(), h.ctx);
				assert.equal(readExit(h).type, "done");
			}),
		);

		void it(
			"closes with done at the next normal completion after /auto-exit re-arms it",
			withFakeTimers(true, async (h) => {
				escapeDuringCompaction(h);
				assertTakenOver(h);

				await h.commands.get("auto-exit")?.handler("", commandContext());
				h.emit(inputEvent(undefined), h.ctx);
				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);
				assert.equal(h.shutdowns, 1);
				assert.equal(readExit(h).type, "done");
			}),
		);
	});

	void describe("interactive pane: not a takeover", () => {
		void it(
			"keeps the error the shutdown wrote when the abort comes after session_shutdown (quit, signal)",
			withFakeTimers(true, (h) => {
				const compaction = new AbortController();
				overflowThenCompaction(h, compaction.signal);
				h.emit(sessionShutdownEvent(), h.ctx);
				compaction.abort();
				mock.timers.tick(PAST_BOTH_RECOVERY_WINDOWS_MS);
				mock.timers.tick(0);

				const exit = readExit(h);
				assert.equal(exit.type, "error");
				assert.equal(exit.errorMessage, contextOverflowMessage);
				assert.equal(h.shutdowns, 0, "no second outcome requests a shutdown");
				assert.ok(!takeoverStatusShown(h), "a shutdown is not an operator takeover");
			}),
		);

		void it(
			"fails at the compaction window when an extension cancels the compaction without aborting its signal",
			withFakeTimers(true, (h) => {
				overflowThenCompaction(h, new AbortController().signal);
				compactionAbortedRunSettles(h);

				mock.timers.tick(NATIVE_RECOVERY_WINDOW_MS - 1);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				mock.timers.tick(1);
				mock.timers.tick(0);
				assert.equal(readExit(h).type, "error");
				assert.equal(readExit(h).errorMessage, contextOverflowMessage);
				assert.equal(h.shutdowns, 1);
				assert.ok(!takeoverStatusShown(h));
			}),
		);
	});

	void describe("background child (pi -p): the abort fails the run", () => {
		void it(
			"fails at once on a signal that is already aborted when the compaction reaches the child",
			withFakeTimers(false, (h) => {
				const compaction = new AbortController();
				compaction.abort();
				overflowThenCompaction(h, compaction.signal);
				mock.timers.tick(0);

				const exit = readExit(h);
				assert.equal(exit.type, "error");
				assert.equal(exit.errorMessage, contextOverflowMessage);
				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 1);
				assert.deepEqual(h.statusUpdates, []);
			}),
		);
	});
});
