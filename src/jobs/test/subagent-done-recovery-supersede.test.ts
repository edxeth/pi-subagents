import { mock } from "node:test";
import { stopAllJobs } from "../background-jobs.ts";
import { startBashJob } from "../../../test/support/bash-jobs.ts";
import { assert, createTestDir, describe, it, join, rmSync } from "../../../test/support/index.ts";
import { commandContext } from "../../../test/support/extension-context.ts";
import {
	assertNoExit,
	cleanupRecoveryChild,
	loadRecoveryChild,
	readExit,
	type RecoveryChild,
} from "../../../test/support/recovery-child.ts";
import { assistantMessage } from "../../../test/support/agent-loop-messages.ts";
import { agentEndEvent, agentStartEvent, sessionShutdownEvent } from "../../../test/support/extension-events.ts";
import { publishRunningSubagentCount } from "../../child-run/nested-lifecycle.ts";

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
				publishRunningSubagentCount(() => 1);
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
			startBashJob({
				command: "sleep 30",
				cwd: jobDir,
				logPathFor: (id) => join(jobDir, `${id}.log`),
				onEnd: () => {},
			});

			try {
				await withFakeTimers(false, (h) => {
					publishRunningSubagentCount(() => 0);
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
				h.emit(agentStartEvent(), h.ctx);
				h.emit(sessionShutdownEvent(), h.ctx);
				assert.equal(readExit(h).type, "done");
			}),
		);

		void it(
			"restarts the tool-use boundary chain after a held successful turn",
			withFakeTimers(true, (h) => {
				publishRunningSubagentCount(() => 1);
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
		void it("reports a permanent provider error from the continuation, not the staged success", (t) => {
			t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild({ interactive: false });

			try {
				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				assertNoExit(h);

				h.emit(agentStartEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("error", "insufficient_quota")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				t.mock.timers.tick(0);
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
