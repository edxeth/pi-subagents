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
	sessionCompactEvent,
	sessionShutdownEvent,
	turnStartEvent,
} from "./extension-events.ts";

// Ticket 24. README "Child lifecycle" (auto-exit): once the operator interrupts (Escape) or sends input, auto-exit
// is disabled for the session and the child stays open until /auto-exit re-arms it; background children are
// unaffected. The child's own recovery (provider-error nudges and their forced close, the tool-use boundary nudge
// and its exhaustion, the close on a permanent error, the deadline on Pi's overflow recovery) is autonomous: it
// must not start in a run the operator owns. Pi's own retry and compact-and-retry stay Pi's and are not touched.
// The error stays recorded: a quit without a later successful turn reports it, a later successful turn supersedes it.
// The same paths without a takeover keep their failures: src/runtime/test/subagent-done-recovery.test.ts (pane by default).
const contextOverflowMessage = "Your input exceeds the context window of this model";

const retryableProviderError = "Connection error.";

const permanentProviderError = "insufficient_quota";

/** The harness asks for 10, 20 and 30 ms provider-recovery windows; each is raised to the 10 s minimum. */
const PROVIDER_RECOVERY_WINDOW_MS = 10_000;

/** Past both 180 s native-recovery windows and all three provider-recovery windows. */
const PAST_EVERY_RECOVERY_WINDOW_MS = 400_000;

const NATIVE_RECOVERY_WINDOW_MS = 180_000;

const AUTO_EXIT_STATUS_KEY = "pi-subagent-auto-exit";

const AUTO_EXIT_DISABLED_MSG = "Auto-exit disabled — close manually or /auto-exit to re-enable";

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

function overflowCompactionFailed(aborted: boolean): SessionCompactFailedEvent {
	return { type: "session_compact_failed", reason: "overflow", aborted, willRetry: false, fromExtension: false };
}

/** Every way the operator takes a pane over, each as Pi emits it. */
const takeovers: Array<{ name: string; takeOver: (h: RecoveryChild) => void }> = [
	{
		name: "Escape during the run",
		takeOver: (h) => {
			h.emit(agentStartEvent(), h.ctx);
			h.emit(agentEndEvent([assistantMessage("aborted")]), h.ctx);
			h.emit({ type: "agent_settled", aborted: true }, h.ctx);
		},
	},
	{
		name: "operator steer during the run",
		takeOver: (h) => {
			h.emit(agentStartEvent(), h.ctx);
			h.emit(inputEvent("steer"), h.ctx);
			h.emit(turnStartEvent(1), h.ctx);
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
			h.emit({ type: "agent_settled", aborted: false }, h.ctx);
		},
	},
	{
		name: "Escape before the run settles (ticket 20)",
		takeOver: (h) => {
			h.emit(agentStartEvent(), h.ctx);
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx);
			h.emit({ type: "agent_settled", aborted: true }, h.ctx);
		},
	},
	{
		name: "Escape during Pi's overflow compaction (ticket 23)",
		takeOver: (h) => {
			const compaction = new AbortController();
			h.emit(agentStartEvent(), h.ctx);
			h.emit(agentEndEvent([assistantMessage("error", contextOverflowMessage)]), h.ctx);
			h.emit(sessionBeforeCompactEvent(compaction.signal), h.ctx);
			compaction.abort();
			h.emit(overflowCompactionFailed(true), h.ctx);
			h.emit({ type: "agent_settled", aborted: false }, h.ctx);
		},
	},
];

const escapeTakeover = takeovers[0].takeOver;

/** The operator types a new prompt into the idle pane and Pi starts its run. */
function operatorPrompt(h: RecoveryChild) {
	h.emit(inputEvent(undefined), h.ctx);
	h.emit(agentStartEvent(), h.ctx);
}

/** /auto-exit, then the operator's next prompt, which consumes the re-arm. */
async function reArmThenPrompt(h: RecoveryChild) {
	await h.commands.get("auto-exit")?.handler("", commandContext());
	operatorPrompt(h);
}

async function takeOverThenReArm(h: RecoveryChild) {
	escapeTakeover(h);
	await reArmThenPrompt(h);
}

function endRun(h: RecoveryChild, stopReason: "stop" | "toolUse" | "error", errorMessage?: string) {
	h.emit(agentEndEvent([assistantMessage(stopReason, errorMessage)]), h.ctx);
}

/** Pi's own compact-and-retry of the overflow starts and fails; Pi then settles the run. */
function piOverflowRecoveryFails(h: RecoveryChild) {
	h.emit(sessionBeforeCompactEvent(new AbortController().signal), h.ctx);
	h.emit(overflowCompactionFailed(false), h.ctx);
	h.emit({ type: "agent_settled", aborted: false }, h.ctx);
}

function settle(h: RecoveryChild) {
	h.emit({ type: "agent_settled", aborted: false }, h.ctx);
}

function passEveryRecoveryWindow() {
	mock.timers.tick(PAST_EVERY_RECOVERY_WINDOW_MS);
	mock.timers.tick(0);
}

function assertOperatorOwnsPane(h: RecoveryChild) {
	assert.equal(h.shutdowns, 0, "the pane stays open");
	assertNoExit(h);
	assert.deepEqual(h.sentMessages, [], "no autonomous nudge");
	assert.equal(h.statusUpdates.findLast((update) => update.key === AUTO_EXIT_STATUS_KEY)?.text, AUTO_EXIT_DISABLED_MSG);
}

function assertQuitReports(h: RecoveryChild, expected: { type: "done" } | { type: "error"; errorMessage: string }) {
	h.emit(sessionShutdownEvent(), h.ctx);
	const exit = readExit(h);
	assert.equal(exit.type, expected.type);

	if (expected.type === "error") assert.equal(exit.errorMessage, expected.errorMessage);
}

void describe("subagent-done.ts recovery in a run the operator owns (ticket 24)", () => {
	void describe("interactive pane after a takeover: no autonomous recovery, the error kept for the quit", () => {
		for (const { name, takeOver } of takeovers) {
			void it(
				`${name}: a later prompt that overflows arms no deadline on Pi's overflow recovery`,
				withFakeTimers(true, (h) => {
					takeOver(h);
					operatorPrompt(h);
					endRun(h, "error", contextOverflowMessage);
					piOverflowRecoveryFails(h);
					passEveryRecoveryWindow();
					assertOperatorOwnsPane(h);

					assertQuitReports(h, { type: "error", errorMessage: contextOverflowMessage });
				}),
			);

			void it(
				`${name}: a later prompt that ends on a retryable provider error gets no nudge and no forced close`,
				withFakeTimers(true, (h) => {
					takeOver(h);
					operatorPrompt(h);
					endRun(h, "error", retryableProviderError);
					settle(h);
					passEveryRecoveryWindow();
					assertOperatorOwnsPane(h);

					assertQuitReports(h, { type: "error", errorMessage: retryableProviderError });
				}),
			);
		}

		void it(
			"a later overflow with no compaction at all is not failed at the no-compaction grace",
			withFakeTimers(true, (h) => {
				escapeTakeover(h);
				operatorPrompt(h);
				endRun(h, "error", contextOverflowMessage);
				settle(h);
				passEveryRecoveryWindow();
				assertOperatorOwnsPane(h);

				assertQuitReports(h, { type: "error", errorMessage: contextOverflowMessage });
			}),
		);

		void it(
			"a later permanent provider error does not close the pane",
			withFakeTimers(true, (h) => {
				escapeTakeover(h);
				operatorPrompt(h);
				endRun(h, "error", permanentProviderError);
				settle(h);
				passEveryRecoveryWindow();
				assertOperatorOwnsPane(h);

				assertQuitReports(h, { type: "error", errorMessage: permanentProviderError });
			}),
		);

		void it(
			"later tool-use boundary endings get no nudge and no exhaustion failure",
			withFakeTimers(true, (h) => {
				escapeTakeover(h);

				for (let run = 0; run < 3; run++) {
					operatorPrompt(h);
					endRun(h, "toolUse");
					settle(h);
				}

				passEveryRecoveryWindow();
				assertOperatorOwnsPane(h);

				assertQuitReports(h, { type: "done" });
			}),
		);

		void it(
			"a retryable error in the same run as an operator steer gets no nudge",
			withFakeTimers(true, (h) => {
				h.emit(agentStartEvent(), h.ctx);
				h.emit(inputEvent("steer"), h.ctx);
				h.emit(turnStartEvent(1), h.ctx);
				endRun(h, "error", retryableProviderError);
				settle(h);
				passEveryRecoveryWindow();
				assertOperatorOwnsPane(h);

				assertQuitReports(h, { type: "error", errorMessage: retryableProviderError });
			}),
		);

		void it(
			"Pi's own compact-and-retry that recovers the overflow reports done at the quit",
			withFakeTimers(true, (h) => {
				escapeTakeover(h);
				operatorPrompt(h);
				endRun(h, "error", contextOverflowMessage);
				h.emit(sessionBeforeCompactEvent(new AbortController().signal), h.ctx);
				h.emit(sessionCompactEvent(), h.ctx);
				endRun(h, "stop");
				settle(h);
				passEveryRecoveryWindow();
				assertOperatorOwnsPane(h);

				assertQuitReports(h, { type: "done" });
			}),
		);

		void it(
			"Pi's own retry that recovers a provider error reports done at the quit",
			withFakeTimers(true, (h) => {
				escapeTakeover(h);
				operatorPrompt(h);
				endRun(h, "error", retryableProviderError);
				h.emit(agentStartEvent(), h.ctx);
				endRun(h, "stop");
				settle(h);
				passEveryRecoveryWindow();
				assertOperatorOwnsPane(h);

				assertQuitReports(h, { type: "done" });
			}),
		);
	});

	void describe("interactive pane after /auto-exit re-arms it: the autonomous recovery is back", () => {
		void it(
			"nudges a retryable provider error and closes as failed when the nudges run out",
			withFakeTimers(true, async (h) => {
				await takeOverThenReArm(h);

				for (let failure = 0; failure < 3; failure++) {
					endRun(h, "error", retryableProviderError);
					mock.timers.tick(PROVIDER_RECOVERY_WINDOW_MS);
					mock.timers.tick(0);
				}

				assert.deepEqual(h.sentMessages, ["continue", "continue"]);
				assert.equal(h.shutdowns, 1);
				assert.equal(readExit(h).type, "error");
				assert.match(readExit(h).errorMessage, /recovery exhausted after 3 consecutive/);
			}),
		);

		void it(
			"fails an overflow whose Pi recovery does not finish, at the native window",
			withFakeTimers(true, async (h) => {
				await takeOverThenReArm(h);
				endRun(h, "error", contextOverflowMessage);

				mock.timers.tick(NATIVE_RECOVERY_WINDOW_MS - 1);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);

				mock.timers.tick(1);
				mock.timers.tick(0);
				assert.equal(readExit(h).type, "error");
				assert.equal(readExit(h).errorMessage, contextOverflowMessage);
				assert.equal(h.shutdowns, 1);
			}),
		);

		void it(
			"nudges a tool-use boundary ending",
			withFakeTimers(true, async (h) => {
				await takeOverThenReArm(h);
				endRun(h, "toolUse");

				assert.deepEqual(h.sentMessages, ["continue"]);
				assert.deepEqual(h.sentMessageOptions, [{ deliverAs: "steer" }]);
			}),
		);

		void it(
			"counts tool-use boundary endings afresh: a run the operator owned ends the earlier chain",
			withFakeTimers(true, async (h) => {
				h.emit(agentStartEvent(), h.ctx);
				endRun(h, "toolUse");
				endRun(h, "toolUse");
				assert.deepEqual(h.sentMessages, ["continue", "continue"]);

				escapeTakeover(h);
				operatorPrompt(h);
				endRun(h, "toolUse");
				settle(h);
				await reArmThenPrompt(h);
				endRun(h, "toolUse");
				mock.timers.tick(0);

				assert.deepEqual(h.sentMessages, ["continue", "continue", "continue"]);
				assert.equal(h.shutdowns, 0);
				assertNoExit(h);
			}),
		);

		void it(
			"closes on a permanent provider error",
			withFakeTimers(true, async (h) => {
				await takeOverThenReArm(h);
				endRun(h, "error", permanentProviderError);
				mock.timers.tick(0);

				assert.equal(h.shutdowns, 1);
			}),
		);
	});

	void describe("background child (pi -p): input does not stop its recovery", () => {
		void it(
			"nudges a retryable provider error after a steer, as before",
			withFakeTimers(false, (h) => {
				h.emit(agentStartEvent(), h.ctx);
				h.emit(inputEvent("steer"), h.ctx);
				h.emit(turnStartEvent(1), h.ctx);
				endRun(h, "error", retryableProviderError);
				mock.timers.tick(PROVIDER_RECOVERY_WINDOW_MS);
				mock.timers.tick(0);

				assert.deepEqual(h.sentMessages, ["continue"]);
				assert.deepEqual(h.statusUpdates, []);
			}),
		);

		void it(
			"fails an overflow after a steer at the native window, as before",
			withFakeTimers(false, (h) => {
				h.emit(agentStartEvent(), h.ctx);
				h.emit(inputEvent("steer"), h.ctx);
				h.emit(turnStartEvent(1), h.ctx);
				endRun(h, "error", contextOverflowMessage);
				mock.timers.tick(NATIVE_RECOVERY_WINDOW_MS);
				mock.timers.tick(0);

				assert.equal(readExit(h).type, "error");
				assert.equal(h.shutdowns, 1);
			}),
		);
	});
});
