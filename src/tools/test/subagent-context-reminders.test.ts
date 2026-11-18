import { describe, it } from "node:test";
import {
	getContextReminderThresholds,
	installSubagentContextReminders,
	parseContextWarnStep,
	parseContextWarnThreshold,
	rearmContextThresholds,
	SUBAGENT_CONTEXT_REMINDER_ENTRY,
	selectContextReminder,
} from "../context-reminders.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	assert,
	createTestDir,
	join,
	readFileSync,
	rmSync,
	sleep,
	writeFileSync,
} from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder, type RecordedEntryData } from "../../../test/support/extension-recorder.ts";
import { subagentDoneExtension } from "../../../test/support/project.ts";
import {
	agentEndEvent,
	agentStartEvent,
	messageEndEvent,
	sessionStartEvent,
	toolResultEvent,
	turnEndEvent,
} from "../../../test/tools/extension-events.ts";
import { assistantMessage, userMessageWithText } from "../../../test/tools/agent-loop-messages.ts";

function reminderContext(usage: { tokens: number; contextWindow: number; percent: number }) {
	return extensionContext({ getContextUsage: () => usage });
}

/** The queued reminder text: the child sends plain strings when it steers. */
function sentText(recorder: ExtensionRecorder, index: number): string {
	const content = recorder.sentUserMessages.at(index)?.content;

	return Array.isArray(content) ? "" : (content ?? "");
}

void describe("subagent context reminders", () => {
	void it("treats the configured percentage as the first of three reminders", () => {
		assert.deepEqual(getContextReminderThresholds(80, 5), [80, 85, 90]);
		assert.deepEqual(getContextReminderThresholds(80, 10), [80, 90, 99]);
		assert.deepEqual(getContextReminderThresholds(95, 10), [95, 99]);
		assert.equal(parseContextWarnThreshold("80%"), 80);
		assert.equal(parseContextWarnThreshold("80"), 80);
		assert.equal(parseContextWarnThreshold("91%"), 91);
		assert.equal(parseContextWarnThreshold("99%"), 99);
		assert.equal(parseContextWarnThreshold("80.9%"), 80);
		assert.equal(parseContextWarnThreshold("0.5%"), null);
		assert.equal(parseContextWarnThreshold("off"), null);
		assert.equal(parseContextWarnThreshold(undefined), null);
		assert.equal(parseContextWarnThreshold("100%"), null);
		assert.equal(parseContextWarnThreshold("bogus"), null);
		assert.equal(parseContextWarnStep("10%"), 10);
		assert.equal(parseContextWarnStep("5.9%"), 5);
		assert.equal(parseContextWarnStep("1.9%"), 1);
		assert.equal(parseContextWarnStep("0.5%"), 5);
		assert.equal(parseContextWarnStep(undefined), 5);
		assert.equal(parseContextWarnStep("bogus"), 5);
	});

	void it("includes current and maximum tokens in each progressive reminder", () => {
		const first = selectContextReminder(80, 5, { tokens: 160_000, contextWindow: 200_000, percent: 80 }, new Set());
		assert.equal(first?.threshold, 80);
		assert.match(first?.message ?? "", /160K\/200K tokens \(80\.0%\)/);
		assert.match(first?.message ?? "", /compaction is approaching/);

		const second = selectContextReminder(
			80,
			5,
			{ tokens: 170_000, contextWindow: 200_000, percent: 85 },
			new Set(first?.sentThresholds),
		);

		assert.equal(second?.threshold, 85);
		assert.match(second?.message ?? "", /Wrap up now, even if the work is partially finished/);

		const third = selectContextReminder(
			80,
			5,
			{ tokens: 180_000, contextWindow: 200_000, percent: 90 },
			new Set(second?.sentThresholds),
		);

		assert.equal(third?.threshold, 90);
		assert.match(third?.message ?? "", /deliver your result now per your instructions/);
		assert.equal(
			selectContextReminder(
				80,
				5,
				{ tokens: 190_000, contextWindow: 200_000, percent: 95 },
				new Set(third?.sentThresholds),
			),
			null,
		);
	});

	void it("uses the most urgent warning when usage jumps across levels", () => {
		const reminder = selectContextReminder(80, 5, { tokens: 182_000, contextWindow: 200_000, percent: 91 }, new Set());
		assert.equal(reminder?.threshold, 90);
		assert.deepEqual(reminder?.sentThresholds, [80, 85, 90]);
		assert.match(reminder?.message ?? "", /compaction is imminent/);
	});

	void it("warns after a completed tool batch commits a context jump", () => {
		const originalThreshold = process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
		const originalStep = process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "80%";
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "5%";

		try {
			const recorder = new ExtensionRecorder();
			installSubagentContextReminders(recorder.api);

			const ctx = reminderContext({ tokens: 200_000, contextWindow: 200_000, percent: 70 });

			recorder.emit(toolResultEvent({}), ctx);
			recorder.emit(toolResultEvent({}), ctx);
			recorder.emit(toolResultEvent({}), ctx);

			assert.equal(recorder.sentUserMessages.length, 0, "per-result state is still below the warning threshold");

			const hot = reminderContext({ tokens: 182_000, contextWindow: 200_000, percent: 91 });

			recorder.emit(turnEndEvent(assistantMessage("toolUse")), hot);

			assert.equal(recorder.sentUserMessages.length, 1);
			assert.match(sentText(recorder, 0), /182K\/200K tokens \(91\.0%\)/);
			assert.match(sentText(recorder, 0), /Stop taking new actions/);
		} finally {
			if (originalThreshold == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = originalThreshold;

			if (originalStep == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = originalStep;
		}
	});

	void it("does not queue turn-end warnings for failed or aborted turns", () => {
		const originalThreshold = process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "80%";

		try {
			const recorder = new ExtensionRecorder();
			installSubagentContextReminders(recorder.api);

			const ctx = reminderContext({ tokens: 182_000, contextWindow: 200_000, percent: 91 });

			for (const stopReason of ["error", "aborted"] as const) {
				recorder.emit(turnEndEvent(assistantMessage(stopReason)), ctx);
			}

			assert.deepEqual(recorder.sentUserMessages, []);
		} finally {
			if (originalThreshold == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = originalThreshold;
		}
	});

	void it("holds a warning only while usage stays at or above its threshold", () => {
		// Compaction frees most of the window, so every warning becomes available again.
		assert.deepEqual(rearmContextThresholds(30, new Set([80, 85, 90])), []);
		// Only the levels the child dropped below come back.
		assert.deepEqual(rearmContextThresholds(86, new Set([80, 85, 90])), [80, 85]);
		// A reload at the same usage must not repeat warnings the child already got.
		assert.equal(rearmContextThresholds(91, new Set([80, 85, 90])), null);
		assert.equal(rearmContextThresholds(30, new Set()), null);
	});

	void it("warns the child again after compaction frees the context window", () => {
		const originalThreshold = process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
		const originalStep = process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "80%";
		// Pin the step: an ambient value would move the thresholds asserted below.
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "5%";

		try {
			const recorder = new ExtensionRecorder();
			installSubagentContextReminders(recorder.api);

			let usage = { tokens: 182_000, contextWindow: 200_000, percent: 91 };

			const ctx = extensionContext({ getContextUsage: () => usage });

			const endToolTurn = () => {
				recorder.emit(turnEndEvent(assistantMessage("toolUse")), ctx);
			};

			// Mark the queued warning as delivered, the way the real child does.
			const deliver = () => {
				recorder.emit(messageEndEvent(userMessageWithText(sentText(recorder, -1))), ctx);
			};

			endToolTurn();
			deliver();
			assert.equal(recorder.sentUserMessages.length, 1);
			assert.deepEqual(recorder.appendedEntries.at(-1), {
				customType: SUBAGENT_CONTEXT_REMINDER_ENTRY,
				data: { sentThresholds: [80, 85, 90] },
			});

			// Compaction frees the window; nothing is due at 30%.
			usage = { tokens: 30_000, contextWindow: 200_000, percent: 30 };
			endToolTurn();
			assert.equal(recorder.sentUserMessages.length, 1);
			assert.deepEqual(recorder.appendedEntries.at(-1), {
				customType: SUBAGENT_CONTEXT_REMINDER_ENTRY,
				data: { sentThresholds: [] },
			});

			// The child fills the window again and must be warned again.
			usage = { tokens: 160_000, contextWindow: 200_000, percent: 80 };
			endToolTurn();
			deliver();
			assert.equal(recorder.sentUserMessages.length, 2);
			assert.match(sentText(recorder, 1), /160K\/200K tokens \(80\.0%\)/);
		} finally {
			if (originalThreshold == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = originalThreshold;

			if (originalStep == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = originalStep;
		}
	});

	void it("never treats a collapsed schedule's mild warning as terminal", () => {
		const originalThreshold = process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
		const originalStep = process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
		// Clamping at 99% collapses this schedule to a single mild warning.
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "99%";
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "5%";

		try {
			const recorder = new ExtensionRecorder();
			const state = installSubagentContextReminders(recorder.api);

			const ctx = reminderContext({ tokens: 199_000, contextWindow: 200_000, percent: 99.5 });

			recorder.emit(turnEndEvent(assistantMessage("toolUse")), ctx);

			recorder.emit(messageEndEvent(userMessageWithText(sentText(recorder, -1))), ctx);

			// The child was only asked to wind down, never told to stop.
			assert.match(sentText(recorder, 0), /start bringing the current work to a close/);
			assert.equal(state.hasDeliveredFinalWarning(), false);
		} finally {
			if (originalThreshold == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = originalThreshold;

			if (originalStep == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = originalStep;
		}
	});

	void it("reports only the final warning, since earlier stages do not end a run", () => {
		const originalThreshold = process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
		const originalStep = process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "80%";
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "5%";

		try {
			const recorder = new ExtensionRecorder();
			const state = installSubagentContextReminders(recorder.api);
			assert.equal(state.hasDeliveredFinalWarning(), false);

			let usage = { tokens: 160_000, contextWindow: 200_000, percent: 80 };

			const ctx = extensionContext({ getContextUsage: () => usage });

			const deliver = () => {
				recorder.emit(turnEndEvent(assistantMessage("toolUse")), ctx);

				recorder.emit(messageEndEvent(userMessageWithText(sentText(recorder, -1))), ctx);
			};

			// Stage 0 only says "start bringing the current work to a close", so a
			// child that finishes afterwards did not stop because of the policy.
			deliver();
			assert.match(sentText(recorder, 0), /start bringing the current work to a close/);
			assert.equal(state.hasDeliveredFinalWarning(), false);

			usage = { tokens: 182_000, contextWindow: 200_000, percent: 91 };
			deliver();
			assert.match(sentText(recorder, 1), /Stop taking new actions/);
			assert.equal(state.hasDeliveredFinalWarning(), true);

			usage = { tokens: 60_000, contextWindow: 200_000, percent: 30 };

			recorder.emit(turnEndEvent(assistantMessage("toolUse")), ctx);

			assert.equal(state.hasDeliveredFinalWarning(), false);
		} finally {
			if (originalThreshold == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = originalThreshold;

			if (originalStep == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = originalStep;
		}
	});

	void it("records context pressure end to end when the child obeys the final warning", async () => {
		const originalThreshold = process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
		const originalStep = process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
		const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		const dir = createTestDir();
		const sessionFile = join(dir, "final-stage-child.jsonl");
		writeFileSync(sessionFile, "");
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "80%";
		process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = "5%";
		process.env.PI_SUBAGENT_AUTO_EXIT = "1";
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			const recorder = new ExtensionRecorder();
			subagentDoneExtension(recorder.api);

			let delivered = 0;

			const ctx = extensionContext({
				getContextUsage: () => ({ tokens: 182_000, contextWindow: 200_000, percent: 91 }),
				// A steer counts as pending from the queue until the child consumes it.
				hasPendingMessages: () => recorder.sentUserMessages.length > delivered,
			});

			recorder.emit(sessionStartEvent(), ctx);
			recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
			recorder.emit({ type: "agent_settled", aborted: false }, ctx);
			assert.match(sentText(recorder, -1), /Stop taking new actions/);
			delivered = recorder.sentUserMessages.length;
			recorder.emit(messageEndEvent(userMessageWithText(sentText(recorder, -1))), ctx);
			recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
			recorder.emit({ type: "agent_settled", aborted: false }, ctx);

			// This is the whole point of the feature: the child that obeyed the
			// final warning must say so on both channels the parent can read.
			assert.equal(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")).completionReason, "context-pressure");
			assert.deepEqual(recorder.appendedEntries.at(-1), {
				customType: "pi-subagent-completion",
				data: { reason: "context-pressure" },
			});
		} finally {
			if (originalThreshold == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = originalThreshold;

			if (originalStep == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_STEP;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_STEP = originalStep;

			if (originalAutoExit == null) delete process.env.PI_SUBAGENT_AUTO_EXIT;
			else process.env.PI_SUBAGENT_AUTO_EXIT = originalAutoExit;

			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("queues one reminder at the completed tool-turn boundary", () => {
		const originalThreshold = process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "80%";

		try {
			const recorder = new ExtensionRecorder();
			installSubagentContextReminders(recorder.api);

			const ctx = reminderContext({ tokens: 160_000, contextWindow: 200_000, percent: 80 });

			recorder.emit(turnEndEvent(assistantMessage("toolUse")), ctx);
			recorder.emit(turnEndEvent(assistantMessage("toolUse")), ctx);

			assert.equal(recorder.sentUserMessages.length, 1);
			assert.match(sentText(recorder, 0), /160K\/200K tokens \(80\.0%\)/);
		} finally {
			if (originalThreshold == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = originalThreshold;
		}
	});

	void it("steers the child, persists delivered reminders, and then auto-exits normally", async () => {
		const originalThreshold = process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
		const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(sessionFile, "");
		process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "80%";
		process.env.PI_SUBAGENT_AUTO_EXIT = "1";
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			const recorder = new ExtensionRecorder();
			subagentDoneExtension(recorder.api);

			// Delivered-reminder markers persist through the real session, so a
			// resumed install restores them the way a live child would.
			const session = SessionManager.inMemory();

			recorder.appendEntry = (customType: string, data?: RecordedEntryData) => {
				session.appendCustomEntry(customType, data);
				recorder.appendedEntries.push({ customType, data });
			};

			let usage = {
				tokens: 160_000,
				contextWindow: 200_000,
				percent: 80,
			};

			let delivered = 0;

			const ctx = extensionContext({
				sessionManager: session,
				getContextUsage: () => usage,
				// A steer counts as pending from the queue until the child consumes it.
				hasPendingMessages: () => recorder.sentUserMessages.length > delivered,
			});

			recorder.emit(sessionStartEvent(), ctx);
			recorder.emit(agentStartEvent(), ctx);
			recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
			recorder.emit({ type: "agent_settled", aborted: false }, ctx);

			assert.equal(recorder.sentUserMessages.length, 1);
			assert.match(sentText(recorder, 0), /160K\/200K tokens \(80\.0%\)/);
			assert.deepEqual(recorder.sentUserMessages[0]?.options, {
				deliverAs: "steer",
			});
			assert.equal(recorder.appendedEntries.length, 0, "queueing alone must not mark delivery");

			const retryRecorder = new ExtensionRecorder();
			installSubagentContextReminders(retryRecorder.api);

			retryRecorder.emit(sessionStartEvent(), ctx);

			retryRecorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
			retryRecorder.emit({ type: "agent_settled", aborted: false }, ctx);

			assert.equal(
				retryRecorder.sentUserMessages.length,
				1,
				"an undelivered queued reminder must be retried after resume",
			);
			delivered = recorder.sentUserMessages.length;
			recorder.emit(messageEndEvent(userMessageWithText(sentText(recorder, 0))), ctx);
			assert.deepEqual(recorder.appendedEntries.at(-1), {
				customType: SUBAGENT_CONTEXT_REMINDER_ENTRY,
				data: { sentThresholds: [80] },
			});

			usage = { tokens: 170_000, contextWindow: 200_000, percent: 85 };
			recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
			recorder.emit({ type: "agent_settled", aborted: false }, ctx);
			assert.equal(recorder.sentUserMessages.length, 2);
			assert.match(sentText(recorder, 1), /170K\/200K tokens \(85\.0%\)/);
			delivered = recorder.sentUserMessages.length;
			recorder.emit(messageEndEvent(userMessageWithText(sentText(recorder, 1))), ctx);

			const resumedRecorder = new ExtensionRecorder();
			installSubagentContextReminders(resumedRecorder.api);
			resumedRecorder.emit(sessionStartEvent(), ctx);
			resumedRecorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
			resumedRecorder.emit({ type: "agent_settled", aborted: false }, ctx);
			assert.equal(
				resumedRecorder.sentUserMessages.length,
				0,
				"persisted levels must not repeat after resume or reload",
			);

			recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
			recorder.emit({ type: "agent_settled", aborted: false }, ctx);
			await sleep(0);
			assert.equal(recorder.appendedEntries.at(-1)?.customType, "pi-subagent-completion");
			// This child only ever saw the mild first warning and then finished its
			// work, so its exit was NOT owned by the context policy.
			assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")), {
				type: "done",
				outputTokens: 0,
			});
			assert.deepEqual(recorder.appendedEntries.at(-1)?.data, { reason: "normal" });
		} finally {
			if (originalThreshold == null) delete process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD;
			else process.env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = originalThreshold;

			if (originalAutoExit == null) delete process.env.PI_SUBAGENT_AUTO_EXIT;
			else process.env.PI_SUBAGENT_AUTO_EXIT = originalAutoExit;

			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
