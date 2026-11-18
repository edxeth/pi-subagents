import { mock } from "node:test";
import { runningJobCount, startJob, stopAllJobs, stopJob } from "../background-jobs.ts";
import { assert, createTestDir, describe, it, join, readFileSync, rmSync, sleep } from "../../../test/support/index.ts";
import { commandContext } from "../../../test/support/extension-context.ts";
import { publishRunningSubagentCountForTest } from "../../../test/support/project.ts";
import {
	assertNoExit,
	cleanupRecoveryChild as cleanup,
	loadRecoveryChild,
	readExit,
	type RecoveryChild,
} from "../../../test/support/recovery-child.ts";
import { waitFor } from "../../../test/support/message-receiver-harness.ts";
import { assistantMessage } from "../../../test/tools/agent-loop-messages.ts";
import {
	agentEndEvent,
	agentStartEvent,
	inputEvent,
	messageEndEvent,
	sessionBeforeCompactEvent,
	sessionCompactEvent,
	sessionShutdownEvent,
	toolExecutionEndEvent,
	turnStartEvent,
} from "../../../test/tools/extension-events.ts";

const contextOverflowMessage = "Your input exceeds the context window of this model";

function emitContextOverflow(h: RecoveryChild) {
	h.emit(agentEndEvent([assistantMessage("error", contextOverflowMessage)]), h.ctx);
}

function beginOverflowCompaction(h: RecoveryChild, signal = new AbortController().signal) {
	h.emit(sessionBeforeCompactEvent(signal), h.ctx);
}

/** The pane's "Auto-exit disabled" status, which an operator takeover sets (ticket 23). */
function takeoverStatusShown(h: RecoveryChild) {
	return h.statusUpdates.some((update) => update.key === "pi-subagent-auto-exit" && update.text);
}

void describe("subagent-done.ts", () => {
	void describe("provider-error recovery wiring (integration)", () => {
		// These drive the REAL subagent-done extension with a realistic flaky-provider
		// message sequence. The original infinite-nudge bug lived in this wiring
		// (message_end resetting the failure chain), not in the isolated controller,
		// so controller-only tests could not catch it. These can.

		void it("does not loop when the agent makes intermittent progress before each error", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				// Failed run 1: a successful tool call, THEN the connection error.
				h.emit(messageEndEvent(assistantMessage("toolUse", undefined, 3)), h.ctx);
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				mock.timers.tick(10_000);
				assert.deepEqual(h.sentMessages, ["continue"]);

				// Failed run 2: again a successful tool call, then error. Pre-fix this
				// reset the chain and looped forever; it must now escalate.
				h.emit(messageEndEvent(assistantMessage("toolUse", undefined, 3)), h.ctx);
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				mock.timers.tick(10_000);
				assert.deepEqual(h.sentMessages, ["continue", "continue"]);

				// Failed run 3 -> kill (no third nudge, error sidecar written).
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				mock.timers.tick(10_000);

				assert.equal(h.sentMessages.length, 2, "must nudge exactly twice, never loop");
				const exit = JSON.parse(readFileSync(`${h.sessionFile}.exit`, "utf8"));
				assert.equal(exit.type, "error");
				assert.match(exit.errorMessage, /exhausted after 3/);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("resets and exits cleanly when a nudge leads to a successful completion", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				// Failed run -> nudge.
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				mock.timers.tick(10_000);
				assert.deepEqual(h.sentMessages, ["continue"]);

				// Recovered run completes normally -> reset + done sidecar, no further nudge.
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				const exit = JSON.parse(readFileSync(`${h.sessionFile}.exit`, "utf8"));
				assert.equal(exit.type, "done");
				assert.equal(h.sentMessages.length, 1);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("nudges after an unfamiliar HTTP 400 provider failure", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(
					agentEndEvent([
						assistantMessage(
							"error",
							'400: {"type":"invalid_request_error","message":"Upstream request failed: Invalid request: text content is empty"}',
						),
					]),
					h.ctx,
				);

				mock.timers.tick(10_000);

				assert.deepEqual(h.sentMessages, ["continue"]);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("nudges an auto-exit child that ends at a tool-use boundary", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);

				assert.deepEqual(h.sentMessages, ["continue"]);
				assert.deepEqual(h.sentMessageOptions, [{ deliverAs: "steer" }]);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);

				assert.equal(readExit(h).type, "done");
				assert.equal(h.sentMessages.length, 1);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("preserves an intentional tool-result termination", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(turnStartEvent(0), h.ctx);
				h.emit(
					toolExecutionEndEvent(
						"intentional-stop",
						"detached_launch",
						{ content: [{ type: "text", text: "started" }], terminate: true },
						false,
					),
					h.ctx,
				);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);

				assert.deepEqual(h.sentMessages, []);
				assert.equal(readExit(h).type, "done");
				assert.equal(h.shutdowns, 1);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("keeps an auto-exit coordinator alive after an async nested launch stops its turn", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(turnStartEvent(0), h.ctx);
				h.emit(
					toolExecutionEndEvent(
						"nested-launch",
						"subagent",
						{ content: [{ type: "text", text: "started" }], terminate: true },
						false,
					),
					h.ctx,
				);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				mock.timers.tick(0);

				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("keeps an auto-exit coordinator alive after an async nested resume stops its turn", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(turnStartEvent(0), h.ctx);
				h.emit(
					toolExecutionEndEvent(
						"nested-resume",
						"subagent_resume",
						{ content: [{ type: "text", text: "resumed" }], terminate: true },
						false,
					),
					h.ctx,
				);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				mock.timers.tick(0);

				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("auto-exits normally after the nested child result produces a final response", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(turnStartEvent(0), h.ctx);
				h.emit(
					toolExecutionEndEvent(
						"nested-launch",
						"subagent",
						{ content: [{ type: "text", text: "started" }], terminate: true },
						false,
					),
					h.ctx,
				);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);

				h.emit(turnStartEvent(1), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);

				assert.equal(h.shutdowns, 1);
				assert.equal(readExit(h).type, "done");
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("does not carry a nested launch stop into the next turn", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(turnStartEvent(0), h.ctx);
				h.emit(
					toolExecutionEndEvent(
						"nested-launch",
						"subagent",
						{ content: [{ type: "text", text: "started" }], terminate: true },
						false,
					),
					h.ctx,
				);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);

				h.emit(turnStartEvent(1), h.ctx);
				h.emit(
					toolExecutionEndEvent(
						"ordinary-stop",
						"detached_launch",
						{ content: [{ type: "text", text: "done" }], terminate: true },
						false,
					),
					h.ctx,
				);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);

				assert.equal(h.shutdowns, 1);
				assert.equal(readExit(h).type, "done");
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("uses tool-boundary recovery when a nested launch did not stop the whole batch", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(turnStartEvent(0), h.ctx);
				h.emit(
					toolExecutionEndEvent(
						"nested-launch",
						"subagent",
						{ content: [{ type: "text", text: "started" }], terminate: true },
						false,
					),
					h.ctx,
				);
				h.emit(
					toolExecutionEndEvent("sibling-work", "exec_command", { content: [{ type: "text", text: "done" }] }, false),
					h.ctx,
				);
				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);

				assert.deepEqual(h.sentMessages, ["continue"]);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("stays alive after an intermediate child result while a sibling is still running", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				publishRunningSubagentCountForTest(() => 1);

				h.emit(turnStartEvent(1), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);

				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		// README "Auto-exit": a background job the child started keeps it open like a running child; the job's exit
		// message starts the next turn, and that turn's normal end closes the child.
		for (const interactive of [true, false]) {
			void it(`stays alive while its background job runs, and ends at the first normal end after it (${interactive ? "interactive pane" : "pi -p"})`, async () => {
				const jobDir = createTestDir();

				const job = startJob({
					command: "sleep 30",
					cwd: jobDir,
					logPathFor: (id) => join(jobDir, `${id}.log`),
					onEnd: () => {},
				});

				mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
				const h = loadRecoveryChild({ interactive });

				try {
					publishRunningSubagentCountForTest(() => 0);

					h.emit(turnStartEvent(1), h.ctx);
					h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
					h.emit({ type: "agent_settled", aborted: false }, h.ctx);
					mock.timers.tick(0);

					assert.equal(h.shutdowns, 0, "no shutdown while the job runs");
					assertNoExit(h);

					mock.timers.reset();
					stopJob(job.id);
					await waitFor(() => runningJobCount() === 0, "the job's end");

					mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
					h.emit(turnStartEvent(2), h.ctx);
					h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
					h.emit({ type: "agent_settled", aborted: false }, h.ctx);
					mock.timers.tick(0);

					assert.equal(h.shutdowns, 1);
					assert.equal(readExit(h).type, "done");
				} finally {
					cleanup(h.dir);
					mock.timers.reset();
					await stopAllJobs();
					rmSync(jobDir, { recursive: true, force: true });
				}
			});
		}

		void it("honors /auto-exit re-arm across multiple extension-delivered child results", async () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				publishRunningSubagentCountForTest(() => 1);

				h.emit(agentStartEvent(), h.ctx);
				h.emit(inputEvent("steer"), h.ctx);
				await h.commands.get("auto-exit")?.handler("", commandContext());

				h.emit(inputEvent("steer"), h.ctx);
				h.emit(agentStartEvent(), h.ctx);
				h.emit(turnStartEvent(1), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				publishRunningSubagentCountForTest(() => 0);
				h.emit(inputEvent("steer"), h.ctx);
				h.emit(agentStartEvent(), h.ctx);
				h.emit(turnStartEvent(2), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);

				assert.equal(h.shutdowns, 1);
				assert.equal(readExit(h).type, "done");
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("fails instead of looping after repeated tool-use boundary endings", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				for (let attempt = 0; attempt < 3; attempt++) {
					h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				}

				mock.timers.tick(0);

				assert.deepEqual(h.sentMessages, ["continue", "continue"]);
				assert.equal(h.shutdowns, 1);
				const exit = readExit(h);
				assert.equal(exit.type, "error");
				assert.equal(exit.stopReason, "toolUse");
				assert.match(exit.errorMessage, /3 consecutive tool-use boundary/i);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("bounds recovery when provider errors alternate with tool-use endings", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				for (let attempt = 0; attempt < 2; attempt++) {
					h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
					h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
					mock.timers.tick(10_000);
				}

				h.emit(agentEndEvent([assistantMessage("toolUse")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				mock.timers.tick(0);

				assert.equal(h.shutdowns, 1);
				assert.equal(readExit(h).type, "error");
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("reports permanent provider errors on shutdown without recovery nudges", async () => {
			const h = loadRecoveryChild();

			try {
				h.emit(agentEndEvent([assistantMessage("error", "insufficient_quota")]), h.ctx);
				await sleep(20);
				h.emit(sessionShutdownEvent(), h.ctx);

				const exit = JSON.parse(readFileSync(`${h.sessionFile}.exit`, "utf8"));
				assert.equal(exit.type, "error");
				assert.equal(exit.errorMessage, "insufficient_quota");
				assert.equal(h.sentMessages.length, 0);
				assert.equal(h.shutdowns, 1);
			} finally {
				cleanup(h.dir);
			}
		});

		void it("cancels an armed recovery timer when a later permanent error requests shutdown", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				h.emit(agentEndEvent([assistantMessage("error", "insufficient_quota")]), h.ctx);

				mock.timers.tick(10_000);
				h.emit(sessionShutdownEvent(), h.ctx);
				const exit = JSON.parse(readFileSync(`${h.sessionFile}.exit`, "utf8"));
				assert.equal(exit.type, "error");
				assert.equal(exit.errorMessage, "insufficient_quota");
				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 1);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("defers context-overflow errors to active Pi compaction without extension nudges", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				emitContextOverflow(h);
				beginOverflowCompaction(h);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				mock.timers.tick(30_000);
				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				h.emit(sessionCompactEvent(), h.ctx);
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
				h.emit({ type: "agent_settled", aborted: false }, h.ctx);
				assert.equal(readExit(h).type, "done");
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("gives an overflow compaction its own full window instead of the time already spent waiting for it", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				emitContextOverflow(h);
				mock.timers.tick(100_000);
				beginOverflowCompaction(h);

				// 200s after the error is past the 180s no-compaction grace, but only 100s into the compaction window.
				mock.timers.tick(100_000);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				mock.timers.tick(80_001);
				assert.equal(readExit(h).type, "error");
				assert.equal(h.shutdowns, 1);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("ignores a compaction that starts when no overflow recovery is pending", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				const controller = new AbortController();
				beginOverflowCompaction(h, controller.signal);
				controller.abort();
				mock.timers.tick(200_000);

				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("keeps the no-compaction grace for a compaction that is not a retried overflow", () => {
			const compactions = [
				{ reason: "threshold", willRetry: false },
				{ reason: "manual", willRetry: false },
				{ reason: "overflow", willRetry: false },
			] as const;

			for (const compaction of compactions) {
				mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
				const h = loadRecoveryChild();

				try {
					emitContextOverflow(h);
					mock.timers.tick(100_000);
					const controller = new AbortController();
					h.emit({ ...sessionBeforeCompactEvent(controller.signal), ...compaction }, h.ctx);

					// Its abort is not tied to the recovery, and it does not restart the recovery window.
					controller.abort();
					assertNoExit(h);

					mock.timers.tick(80_001);
					assert.equal(readExit(h).type, "error", `${compaction.reason} compaction extended the recovery window`);
					assert.equal(h.shutdowns, 1);
					assert.ok(
						!takeoverStatusShown(h),
						`the ${compaction.reason} compaction's abort read as an operator takeover`,
					);
				} finally {
					cleanup(h.dir);
					mock.timers.reset();
				}
			}
		});

		void it("fails context-overflow errors when Pi compaction does not start", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();

			try {
				emitContextOverflow(h);

				mock.timers.tick(179_999);
				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				mock.timers.tick(1);
				mock.timers.tick(0);
				const exit = readExit(h);
				assert.equal(exit.type, "error");
				assert.equal(exit.errorMessage, contextOverflowMessage);
				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 1);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		// In a pane the same abort is an operator takeover: test/tools/subagent-done-compaction-takeover.test.ts (ticket 23).
		void it("fails context-overflow errors when active Pi compaction aborts (pi -p)", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild({ interactive: false });
			const abortController = new AbortController();

			try {
				emitContextOverflow(h);
				beginOverflowCompaction(h, abortController.signal);

				abortController.abort();
				mock.timers.tick(0);

				const exit = readExit(h);
				assert.equal(exit.type, "error");
				assert.equal(exit.errorMessage, contextOverflowMessage);
				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 1);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("ignores stale compaction aborts after Pi recovery is superseded", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild();
			const oldAbort = new AbortController();

			try {
				emitContextOverflow(h);
				beginOverflowCompaction(h, oldAbort.signal);
				h.emit(sessionCompactEvent(), h.ctx);

				emitContextOverflow(h);
				beginOverflowCompaction(h);
				oldAbort.abort();
				mock.timers.tick(0);

				assert.deepEqual(h.sentMessages, []);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
				assert.ok(!takeoverStatusShown(h), "a stale abort read as an operator takeover");
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("shows the recovery countdown in an interactive pane and clears it when the nudge fires", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild({ interactive: true });

			try {
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);

				const shown = h.statusUpdates.filter((update) => update.text !== undefined);
				assert.ok(shown.length > 0, "the operator sees no countdown for the pending retry");
				assert.ok(shown.every((update) => update.key === "pi-subagent-recovery"));

				mock.timers.tick(10_000);
				assert.deepEqual(h.sentMessages, ["continue"]);
				assert.deepEqual(h.statusUpdates.at(-1), { key: "pi-subagent-recovery", text: undefined });
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("never touches the status bar of a background child", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild({ interactive: false });

			try {
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				mock.timers.tick(10_000);

				assert.deepEqual(h.sentMessages, ["continue"], "the retry itself still runs");
				assert.deepEqual(h.statusUpdates, []);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});

		void it("writes background provider errors on shutdown and cancels pending retry timers", () => {
			mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const h = loadRecoveryChild({ interactive: false });

			try {
				h.emit(agentEndEvent([assistantMessage("error", "Connection error.")]), h.ctx);
				h.emit(sessionShutdownEvent(), h.ctx);
				h.makeContextStale();
				mock.timers.tick(10_000);

				const exit = JSON.parse(readFileSync(`${h.sessionFile}.exit`, "utf8"));
				assert.deepEqual(exit, {
					type: "error",
					errorMessage: "Connection error.",
					stopReason: "error",
					outputTokens: 0,
				});
				assert.equal(h.sentMessages.length, 0);
			} finally {
				cleanup(h.dir);
				mock.timers.reset();
			}
		});
	});
});
