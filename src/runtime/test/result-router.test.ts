import { recordingParent } from "../../../test/runtime/parent-messages.ts";
import { deliverCompletedSubagentResult, routeSubagentOutcome } from "../result-router.ts";
import { buildCompletedSubagentResult, requestSubagentBatchStop } from "../state.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import {
	getCompletedSubagentResultForTest,
	resetSubagentStateForTest,
	setRunningSubagentForTest,
} from "../../../test/support/project.ts";

function makeRunning(overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
		id: "child-result-router",
		name: "Result child",
		task: "Report result",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: "/tmp/result-child.jsonl",
		...overrides,
	};
}

function makeResult(overrides: Partial<SubagentResult> = {}): SubagentResult {
	return {
		name: "Result child",
		task: "Report result",
		summary: "Finished the delegated work.",
		summarySource: "subagent",
		sessionFile: "/tmp/result-child.jsonl",
		exitCode: 0,
		elapsed: 3,
		...overrides,
	};
}

void describe("result router", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("delivers watcher reap provenance with the report and unchanged status", () => {
		const { pi, sent } = recordingParent();
		routeSubagentOutcome({
			pi,
			running: makeRunning(),
			result: makeResult({ summarySource: "watcher-reaped" }),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});
		assert.equal(sent[0]?.details?.summarySource, "watcher-reaped");
		assert.equal(sent[0]?.details?.status, "completed");
		assert.match(sent[0]?.content ?? "", /Finished the delegated work/);
	});

	void it("tells the parent an early stop was instructed and not to resume it", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Partial findings so far.",
				contextTokens: 182_000,
				contextWindow: 200_000,
				contextWarned: true,
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		const content = sent[0]?.content ?? "";
		assert.match(content, /182K\/200K tokens \(91%\) used at finish/);
		assert.match(content, /stopped early as instructed by its context-warning policy/);
		assert.match(content, /not a failure/);
		assert.match(content, /Do not resume this session/);
		assert.match(content, /launch a fresh sub-agent/i);
	});

	void it("keeps the plain context line when no warning was delivered", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ contextTokens: 40_000, contextWindow: 200_000 }),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		const content = sent[0]?.content ?? "";
		assert.match(content, /40K\/200K tokens \(20%\) used at finish/);
		assert.doesNotMatch(content, /Do not resume this session/);
	});

	void it("still explains an instructed stop when usage reporting is off", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning({ reportContextUsage: false });
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Partial findings so far.",
				contextTokens: 182_000,
				contextWindow: 200_000,
				contextWarned: true,
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		const content = sent[0]?.content ?? "";
		assert.match(content, /stopped early as instructed by its context-warning policy/);
		assert.match(content, /Do not resume this session/);
		// report-context-usage: false still hides the token counts.
		assert.doesNotMatch(content, /182K/);
		assert.doesNotMatch(content, /used at finish/);
	});

	void it("warns that context is spent when a failure follows the final warning", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Background agent exited with code 1",
				summarySource: "runtime",
				errorMessage: "provider overloaded",
				exitCode: 1,
				contextTokens: 182_000,
				contextWindow: 200_000,
				contextExhausted: true,
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		const content = sent[0]?.content ?? "";
		// A provider error is a real failure, so the reassurance must not appear.
		assert.doesNotMatch(content, /not a failure/);
		assert.match(content, /context window is spent/);
		// A provider error is often transient, so the cheap retry stays available.
		assert.match(content, /Resume: pi --session/);
	});

	void it("explains an instructed stop even without a usable token snapshot", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			// resolveFinalContextUsage yields contextWarned with no counts when the
			// model ref does not match the snapshot or the window size is unknown.
			result: makeResult({
				summary: "Partial findings so far.",
				contextWarned: true,
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		const content = sent[0]?.content ?? "";
		assert.match(content, /stopped early as instructed by its context-warning policy/);
		assert.match(content, /Do not resume this session/);
		assert.doesNotMatch(content, /used at finish/);
	});

	void it("routes detached completion through one parent-visible result", () => {
		const { pi, sent } = recordingParent();
		let widgetUpdates = 0;
		const running = makeRunning();
		setRunningSubagentForTest(running);

		const routed = routeSubagentOutcome({
			pi,
			running,
			result: makeResult(),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {
				widgetUpdates += 1;
			},
		});

		assert.equal(routed.kind, "completion");
		assert.equal(routed.completed.status, "completed");
		assert.equal(routed.completed.deliveredTo, "steer");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "steer");
		assert.equal(widgetUpdates, 1);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].customType, "subagent_result");
		assert.equal(sent[0].display, true, "parent-visible completion messages must be displayed");
		assert.equal(sent[0].details.id, running.id);
		assert.equal(sent[0].details.deliveryState, "detached");
		assert.equal(sent[0].details.status, "completed");
		assert.deepEqual(sent[0].options, {
			triggerTurn: true,
			deliverAs: "steer",
		});
	});

	void it("does not redeliver an awaited or already delivered completion", () => {
		const { pi, sent } = recordingParent();

		const awaited = buildCompletedSubagentResult(makeRunning({ deliveryState: "awaited" }), makeResult());
		const deliveredAwaited = deliverCompletedSubagentResult(pi, awaited, (seconds) => `${seconds}s`);
		assert.equal(deliveredAwaited, awaited);
		assert.equal(sent.length, 0);

		const alreadyDelivered = buildCompletedSubagentResult(makeRunning(), makeResult());
		alreadyDelivered.deliveredTo = "steer";
		const deliveredAgain = deliverCompletedSubagentResult(pi, alreadyDelivered, (seconds) => `${seconds}s`);
		assert.equal(deliveredAgain, alreadyDelivered);
		assert.equal(sent.length, 0);
	});

	void it("cancels a pending shutdown timer when the child's result is routed", async () => {
		const { pi, sent } = recordingParent();
		let escalated = false;

		const running = makeRunning({
			shutdownTimer: setTimeout(() => {
				escalated = true;
			}, 25),
		});

		running.shutdownTimer?.unref?.();

		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult(),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.equal(running.shutdownTimer, undefined, "routing the result must drop the escalation handle");

		await new Promise((resolve) => setTimeout(resolve, 40));

		assert.equal(escalated, false, "a child that delivered its result must not be killed afterwards");
		assert.equal(sent.length, 1);
	});

	void it("keeps optional delivery facts in structured completion details", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				deliveryId: "run-1-g2",
				timedOut: "timeout",
				timedOutAfter: 10,
				timeoutBlocksResume: true,
				timeoutWrapUp: { kind: "timeout", seconds: 20, threshold: 80 },
				errorMessage: "provider unavailable",
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.equal(sent.length, 1);
		assert.equal(sent[0].details.deliveryId, "run-1-g2");
		assert.equal(sent[0].details.timedOut, "timeout");
		assert.equal(sent[0].details.timedOutAfter, 10);
		assert.equal(sent[0].details.timeoutBlocksResume, true);
		assert.deepEqual(sent[0].details.timeoutWrapUp, { kind: "timeout", seconds: 20, threshold: 80 });
		assert.equal(sent[0].details.errorMessage, "provider unavailable");
	});

	void it("warns the parent that processes may still run when no budget expired", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ exitCode: 1, error: "cancelled", summary: "Subagent cancelled.", timeoutKillFailed: true }),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.match(sent[0].content, /could not confirm that this sub-agent's processes stopped/);
		assert.equal(sent[0].details.timeoutKillFailed, true);
		assert.equal(getCompletedSubagentResultForTest(running.id)?.status, "cancelled");
	});

	void it("warns once for an unconfirmed stop that also hit a timeout budget", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ exitCode: 143, timedOut: "timeout", timedOutAfter: 10, timeoutKillFailed: true }),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.equal(sent[0].content.match(/could not confirm/g)?.length, 1);
		assert.equal(sent[0].details.timeoutKillFailed, true);
	});

	void it("renders an ordinary non-zero exit as a failed child result", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ exitCode: 2, summary: "Child failed" }),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.match(sent[0].content, /Sub-agent "Result child" failed \(exit 2\)/);
		assert.match(sent[0].content, /Child failed/);
		assert.doesNotMatch(sent[0].content, /completed \(/);
	});

	void it("appends final child context usage after the session reference", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				contextTokens: 145_000,
				contextWindow: 200_000,
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.match(
			sent[0].content,
			/Finished the delegated work\.\n\nSession: \/tmp\/result-child\.jsonl\nResume: pi --session \/tmp\/result-child\.jsonl\n\nSub-agent context: 145K\/200K tokens \(72%\) used at finish\.$/,
		);
		assert.equal(sent[0].details.contextTokens, 145_000);
		assert.equal(sent[0].details.contextWindow, 200_000);
	});

	void it("keeps final context telemetry structured when the agent definition hides it from the parent message", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning({ reportContextUsage: false });
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				contextTokens: 145_000,
				contextWindow: 200_000,
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.doesNotMatch(sent[0].content, /Sub-agent context:/);
		assert.equal(sent[0].details.contextTokens, 145_000);
		assert.equal(sent[0].details.contextWindow, 200_000);
	});

	void it("delivers salvaged child output with provider errors", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Completed the requested implementation.",
				errorMessage: "Provider unavailable",
				contextTokens: 145_000,
				contextWindow: 200_000,
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.match(sent[0].content, /Last output before the failure/);
		assert.match(
			sent[0].content,
			/Sub-agent "Result child" failed after 3s \(provider\/agent error — auto-retry exhausted\)\./,
		);
		assert.match(sent[0].content, /Completed the requested implementation\./);
		assert.doesNotMatch(sent[0].content, /did not produce a result/);
		assert.match(sent[0].content, /Sub-agent context: 145K\/200K tokens \(72%\) used at finish\.$/);
	});

	void it("does not present runtime diagnostics as salvaged child output", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Background agent exited with code 1\n\nprovider stack trace",
				summarySource: "runtime",
				errorMessage: "Provider unavailable",
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.match(sent[0].content, /did not produce a result/);
		assert.doesNotMatch(sent[0].content, /Last output before the failure/);
		assert.doesNotMatch(sent[0].content, /provider stack trace/);
	});

	void it("steers completions for live and auto-exit parents; Pi never wakes a parent for nextTurn", () => {
		const savedAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;

		try {
			delete process.env.PI_SUBAGENT_AUTO_EXIT;
			const { pi: nextTurnParent, sent: nextTurnSent } = recordingParent();
			const nextTurnRunning = makeRunning({ id: "live-parent-child" });
			setRunningSubagentForTest(nextTurnRunning);
			requestSubagentBatchStop();
			routeSubagentOutcome({
				pi: nextTurnParent,
				running: nextTurnRunning,
				result: makeResult(),
				formatElapsed: (seconds) => `${seconds}s`,
				updateWidget: () => {},
			});
			assert.equal(nextTurnSent[0]?.options?.deliverAs, "steer");

			resetSubagentStateForTest();
			process.env.PI_SUBAGENT_AUTO_EXIT = "1";
			const { pi: steerParent, sent: steerSent } = recordingParent();
			const autoExitRunning = makeRunning({ id: "auto-exit-parent-child" });
			setRunningSubagentForTest(autoExitRunning);
			requestSubagentBatchStop();
			routeSubagentOutcome({
				pi: steerParent,
				running: autoExitRunning,
				result: makeResult(),
				formatElapsed: (seconds) => `${seconds}s`,
				updateWidget: () => {},
			});
			assert.equal(steerSent[0]?.options?.deliverAs, "steer");
		} finally {
			if (savedAutoExit === undefined) delete process.env.PI_SUBAGENT_AUTO_EXIT;
			else process.env.PI_SUBAGENT_AUTO_EXIT = savedAutoExit;
		}
	});

	void it("derives a ping's async flag from the blocking flag when the child sets none", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning({ async: undefined, blocking: true });
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				ping: {
					name: "Result child",
					message: "Need parent input.",
				},
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.equal(sent.length, 1);
		assert.equal(sent[0].customType, "subagent_ping");
		assert.equal(
			sent[0].details.async,
			false,
			"a blocking child without an explicit async flag must not report itself as async",
		);
	});

	void it("warns in a help request that the child's last run was a plain process instead of a herdr-core terminal", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				ping: { name: "Result child", message: "Need parent input." },
				backgroundHostFallback: "herdr-core terminal t7 reports no program pid",
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.equal(sent[0].customType, "subagent_ping");
		assert.match(
			sent[0].content,
			new RegExp(
				`\\n\\nWarning: background sub-agent "${running.name}" runs as a plain process, not in a herdr-core terminal: herdr-core terminal t7 reports no program pid\\.`,
			),
		);
	});

	void it("keeps a ping whose child could not be confirmed stopped, and warns before any resume", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		const routed = routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				exitCode: 1,
				error: "cancelled",
				summary: "Subagent cancelled, but its process group could not be confirmed stopped.",
				summarySource: "runtime",
				outputTokens: 42,
				timeoutKillFailed: true,
				ping: { name: "Result child", message: "Need parent input." },
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.deepEqual(routed, { kind: "ping", delivered: true });
		assert.equal(sent[0].customType, "subagent_ping");
		assert.equal(sent[0].details.message, "Need parent input.");
		assert.equal(sent[0].details.outputTokens, 42);
		assert.equal(sent[0].details.timeoutKillFailed, true);
		assert.match(sent[0].content, /Need parent input\./);
		assert.match(sent[0].content, /could not confirm that this sub-agent's processes stopped/);
		assert.match(sent[0].content, /Resume this session only after you have confirmed those old processes stopped/);
	});

	void it("adds no cleanup warning to an ordinary ping", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagentForTest(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ ping: { name: "Result child", message: "Need parent input." } }),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {},
		});

		assert.doesNotMatch(sent[0].content, /Warning|only after you have confirmed/);
		assert.equal(sent[0].details.timeoutKillFailed, undefined);
	});

	void it("leaves a ping to the awaiting caller when steering is off, and still drops the child", () => {
		const { pi, sent } = recordingParent();
		let widgetUpdates = 0;
		const running = makeRunning({ allowSteerDelivery: false });
		setRunningSubagentForTest(running);

		const routed = routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ ping: { name: "Result child", message: "Need parent input." } }),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {
				widgetUpdates += 1;
			},
		});

		assert.deepEqual(routed, { kind: "ping", delivered: false });
		assert.equal(sent.length, 0, "the awaiting call reports the ping, so no steer message may duplicate it");
		assert.equal(widgetUpdates, 1);
		assert.equal(getCompletedSubagentResultForTest(running.id), undefined);
	});

	void it("names the session to resume in a ping only when the child has one", () => {
		for (const [sessionFile, expected] of [
			["/tmp/pinging-child.jsonl", true],
			[undefined, false],
		] as const) {
			const { pi, sent } = recordingParent();
			const running = makeRunning({ sessionFile: sessionFile ?? "/tmp/unused.jsonl" });
			setRunningSubagentForTest(running);

			routeSubagentOutcome({
				pi,
				running,
				result: makeResult({ sessionFile, ping: { name: "Result child", message: "Need parent input." } }),
				formatElapsed: (seconds) => `${seconds}s`,
				updateWidget: () => {},
			});

			assert.equal(sent.length, 1);

			if (expected) {
				assert.match(sent[0].content, /Resume: pi --session \/tmp\/pinging-child\.jsonl/);
			} else {
				assert.doesNotMatch(sent[0].content, /Session:|Resume:|undefined/);
			}
		}
	});

	void it("routes child pings without caching a completed result", () => {
		const { pi, sent } = recordingParent();
		let widgetUpdates = 0;
		const running = makeRunning();
		setRunningSubagentForTest(running);

		const routed = routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				ping: {
					name: "Result child",
					message: "Need parent input.",
				},
			}),
			formatElapsed: (seconds) => `${seconds}s`,
			updateWidget: () => {
				widgetUpdates += 1;
			},
		});

		assert.equal(routed.kind, "ping");
		assert.equal(getCompletedSubagentResultForTest(running.id), undefined);
		assert.equal(widgetUpdates, 1);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].customType, "subagent_ping");
		assert.equal(sent[0].display, true, "the operator must see that a child asked for help");
		assert.equal(sent[0].details.id, running.id);
		assert.equal(sent[0].details.message, "Need parent input.");
		assert.match(sent[0].content, /Need parent input\./);
		assert.deepEqual(sent[0].options, {
			triggerTurn: true,
			deliverAs: "steer",
		});
	});
});
