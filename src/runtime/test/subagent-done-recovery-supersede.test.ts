import { mock } from "node:test";
import { startJob, stopAllJobs } from "../background-jobs.ts";
import { assert, createTestDir, describe, it, join, rmSync, sleep } from "../../../test/support/index.ts";
import { commandContext } from "../../../test/support/extension-context.ts";
import { publishRunningSubagentCountForTest } from "../../../test/support/project.ts";
import {
	assertNoExit,
	cleanupRecoveryChild,
	loadRecoveryChild,
	readExit,
	type RecoveryChild,
} from "../../../test/support/recovery-child.ts";
import { assistantMessage } from "../../../test/tools/agent-loop-messages.ts";
import { agentEndEvent, agentStartEvent, sessionShutdownEvent } from "../../../test/tools/extension-events.ts";

// Ticket 20: an abort that arrives only as agent_settled(aborted) (Escape during agent_before_settle) owns the run;
// no recovery armed at the earlier agent_end may nudge, close, or fail it. Ticket 21: a successful assistant turn
// supersedes an earlier error and its recovery even while running children or jobs keep the run open.
// Recovery windows are clamped to 10 s (MIN_PROVIDER_ERROR_RECOVERY_DELAY_MS); Pi-native overflow recovery fails
// 180 s after the error when no compaction starts.
const PAST_RECOVERY_WINDOW_MS = 10_000;

const PAST_NATIVE_RECOVERY_GRACE_MS = 180_001;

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

/** A retryable provider error, then Pi's own retry: a fresh run whose assistant turn succeeds. */
function recoverAfterRetryableError(h: RecoveryChild, ctx = h.ctx) {
	h.emit(agentStartEvent(), h.ctx);
	h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
	h.emit(agentStartEvent(), h.ctx);
	h.emit(agentEndEvent([assistantMessage("stop")]), ctx);
}

void describe("subagent-done.ts recovery ownership", () => {
	void describe("aborted settlement after an armed recovery (ticket 20)", () => {
		void it(
			"cancels provider-error recovery and stays open until /auto-exit (interactive pane)",
			withFakeTimers(true, async (h) => {
				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: true }, h.ctx);

				mock.timers.tick(PAST_RECOVERY_WINDOW_MS * 3);
				assert.deepEqual(h.sentMessages, [], "no autonomous nudge after the operator took over");
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
				assert.ok(h.statusUpdates.some((update) => update.key === AUTO_EXIT_STATUS_KEY && update.text));

				await h.commands.get("auto-exit")?.handler("", commandContext());
				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);
				assert.equal(h.shutdowns, 1);
				assert.equal(readExit(h).type, "done");
			}),
		);

		void it(
			"cancels Pi-native overflow recovery (interactive pane)",
			withFakeTimers(true, (h) => {
				h.emit(agentStartEvent(), h.ctx);
				h.emit(
					agentEndEvent([assistantMessage("error", "Your input exceeds the context window of this model")]),
					h.ctx,
				);
				h.emit({ type: "agent_settled", aborted: true }, h.ctx);

				mock.timers.tick(PAST_NATIVE_RECOVERY_GRACE_MS);
				mock.timers.tick(0);
				assert.equal(h.shutdowns, 0, "no recovery deadline closes the pane after the operator took over");
				assertNoExit(h);
			}),
		);

		void it(
			"cancels recovery and reports the unrecovered error at shutdown (pi -p)",
			withFakeTimers(false, (h) => {
				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: true }, h.ctx);

				mock.timers.tick(PAST_RECOVERY_WINDOW_MS * 3);
				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				h.emit(sessionShutdownEvent(), h.ctx);
				assert.equal(readExit(h).type, "error");
				assert.equal(readExit(h).errorMessage, "Connection error.");
			}),
		);
	});

	void describe("successful turn while the run stays open (ticket 21)", () => {
		void it(
			"supersedes the error while a live child holds the run (interactive pane)",
			withFakeTimers(true, (h) => {
				publishRunningSubagentCountForTest(() => 1);
				recoverAfterRetryableError(h);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);

				mock.timers.tick(PAST_RECOVERY_WINDOW_MS * 3);
				assert.deepEqual(h.sentMessages, [], "a recovered run gets no recovery nudge");
				assert.equal(h.shutdowns, 0, "the live child still holds the run open");
				assertNoExit(h);

				h.emit(sessionShutdownEvent(), h.ctx);
				assert.equal(readExit(h).type, "done", "the recovered error is not the run's verdict");
			}),
		);

		void it("supersedes the error while a background job holds the run (pi -p)", async () => {
			const jobDir = createTestDir();
			startJob({
				command: "sleep 30",
				cwd: jobDir,
				logPathFor: (id) => join(jobDir, `${id}.log`),
				onEnd: () => {},
			});

			try {
				await withFakeTimers(false, (h) => {
					publishRunningSubagentCountForTest(() => 0);
					recoverAfterRetryableError(h);
					h.emit({ type: "agent_settled", aborted: false }, h.ctx);

					mock.timers.tick(PAST_RECOVERY_WINDOW_MS * 3);
					assert.deepEqual(h.sentMessages, []);
					assert.equal(h.shutdowns, 0, "the running job still holds the run open");
					assertNoExit(h);

					h.emit(sessionShutdownEvent(), h.ctx);
					assert.equal(readExit(h).type, "done");
				})();
			} finally {
				await stopAllJobs();
				rmSync(jobDir, { recursive: true, force: true });
			}
		});

		void it(
			"supersedes the error when queued input continues the run",
			withFakeTimers(false, (h) => {
				recoverAfterRetryableError(h, { ...h.ctx, hasPendingMessages: () => true });
				// The queued input starts the next run; a shutdown during it must not report the recovered error.
				h.emit(agentStartEvent(), h.ctx);
				h.emit(sessionShutdownEvent(), h.ctx);
				assert.equal(readExit(h).type, "done");
			}),
		);

		void it(
			"restarts the tool-use boundary chain after a held successful turn",
			withFakeTimers(true, (h) => {
				publishRunningSubagentCountForTest(() => 1);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				mock.timers.tick(0);

				assert.deepEqual(h.sentMessages, ["continue", "continue", "continue"]);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
			}),
		);
	});

	void describe("continuation after staged success", () => {
		// Ticket 18: success is staged at agent_end and published at agent_settled; a later agent_start in the
		// same run invalidates it, so a continuation that ends in a permanent error never publishes done.
		void it("reports a permanent provider error from the continuation, not the staged success", async () => {
			const h = loadRecoveryChild({ interactive: false });

			try {
				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				assertNoExit(h);

				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("error", "insufficient_quota")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				await sleep(0);
				assertNoExit(h);
				assert.equal(h.shutdowns, 1);

				h.emit(sessionShutdownEvent(), h.ctx);
				assert.equal(readExit(h).type, "error");
				assert.equal(readExit(h).errorMessage, "insufficient_quota");
			} finally {
				cleanupRecoveryChild(h.dir);
			}
		});
	});
});
