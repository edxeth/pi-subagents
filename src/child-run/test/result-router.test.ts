import { recordingParent } from "../../../test/support/parent-messages.ts";
import { deliverCompletedSubagentResult, routeSubagentOutcome, steerOutcomeWhenDone } from "../result-router.ts";
import { buildCompletedSubagentResult, widgetManager } from "../state.ts";
import { onRosterChange } from "../../agents/roster-change.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import {
	getCompletedSubagentResult,
	resetSubagentState,
	setRunningSubagent,
} from "../../../test/support/running-subagents.ts";

function makeRunning(overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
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

	return runningSubagent;
}

function makeResult(overrides: Partial<SubagentResult> = {}) {
	const subagentResult: SubagentResult = {
		name: "Result child",
		task: "Report result",
		summary: "Finished the delegated work.",
		summarySource: "subagent",
		sessionFile: "/tmp/result-child.jsonl",
		exitCode: 0,
		elapsed: 3,
		...overrides,
	};

	return subagentResult;
}

void describe("result router", () => {
	afterEach(() => resetSubagentState());

	void it("delivers watcher reap provenance with the report and unchanged status", () => {
		const { pi, sent } = recordingParent();
		routeSubagentOutcome({
			pi,
			running: makeRunning(),
			result: makeResult({ summarySource: "watcher-reaped" }),
		});
		assert.equal(sent[0]?.details?.summarySource, "watcher-reaped");
		assert.equal(sent[0]?.details?.status, "completed");
		assert.match(sent[0]?.content ?? "", /Finished the delegated work/);
	});

	const cancelled = {
		summary: "Subagent cancelled.",
		summarySource: "runtime",
		error: "cancelled",
		exitCode: 1,
	} as const;

	void it("tells the parent that the operator stopped the child, why, and not to launch it again", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning({ operatorStop: { by: "operator", note: "wrong branch", wake: true } });

		routeSubagentOutcome({ pi, running, result: makeResult(cancelled) });
		assert.match(sent[0]?.content ?? "", /^Sub-agent "Result child" was stopped by the operator after 3s/);
		assert.match(
			sent[0]?.content ?? "",
			/Operator's note: "wrong branch"\. Do not launch or resume it again unless asked\./,
		);
	});

	void it("still tells the parent about a stop without a note and without a wake, but starts no turn", () => {
		const options: unknown[] = [];
		const contents: string[] = [];

		routeSubagentOutcome({
			pi: {
				sendMessage(message, sentOptions) {
					contents.push(JSON.stringify(message.content));
					options.push(sentOptions);
				},
			},
			running: makeRunning({ operatorStop: { by: "operator", wake: false } }),
			result: makeResult(cancelled),
		});
		assert.deepEqual(options, [{ triggerTurn: false, deliverAs: "steer" }]);
		assert.match(contents[0] ?? "", /stopped by the operator[^]*Do not launch or resume it again unless asked\./);
		assert.doesNotMatch(contents[0] ?? "", /Operator's note/);
	});

	void it("keeps the report of a child that finished as the operator stopped it", () => {
		const { pi, sent } = recordingParent();

		routeSubagentOutcome({
			pi,
			running: makeRunning({ operatorStop: { by: "operator", wake: true } }),
			result: makeResult(),
		});
		assert.match(sent[0]?.content ?? "", /completed[^]*Finished the delegated work\.[^]*asked to stop it as it ended/);
	});

	void it("reports a verified run that the operator cancelled as stopped, not as a provider failure to retry", () => {
		const { pi, sent } = recordingParent();

		routeSubagentOutcome({
			pi,
			running: makeRunning({ verifiedRunDir: "/tmp/run", operatorStop: { by: "operator", wake: true } }),
			result: makeResult({
				summary: "run cancelled",
				exitCode: 1,
				verifiedRunCancelled: true,
				errorMessage: "cancelled: run cancelled",
			}),
		});
		assert.match(sent[0]?.content ?? "", /was stopped by the operator/);
		assert.doesNotMatch(sent[0]?.content ?? "", /provider\/agent error/);
	});

	void it("keeps a verified run's own failure when the operator's stop came after it", () => {
		const { pi, sent } = recordingParent();

		routeSubagentOutcome({
			pi,
			running: makeRunning({ verifiedRunDir: "/tmp/run", operatorStop: { by: "operator", wake: true } }),
			result: makeResult({
				summary: "no candidate passed",
				exitCode: 1,
				errorMessage: "run-failed: no candidate passed",
			}),
		});
		assert.equal(sent[0]?.details.status, "failed");
		assert.match(sent[0]?.content ?? "", /run-failed: no candidate passed[^]*asked to stop it as it ended/);
	});

	void it("adds the operator's stop to a question and to a failed watch, and wakes the parent for neither when told not to", async () => {
		const { pi, sent } = recordingParent();
		const operatorStop = { by: "operator", note: "wrong branch", wake: false } as const;

		routeSubagentOutcome({
			pi,
			running: makeRunning({ operatorStop }),
			result: makeResult({ ping: { name: "Result child", message: "Which port?" } }),
		});
		steerOutcomeWhenDone(
			{ ...pi, appendUsage() {} },
			makeRunning({ operatorStop }),
			Promise.reject(new Error("verified-run wait aborted")),
		);
		await new Promise((resolve) => setImmediate(resolve));

		assert.match(sent[0]?.content ?? "", /Which port\?/);
		assert.match(sent[1]?.content ?? "", /wait aborted/);

		for (const message of sent) {
			assert.equal(message.options?.triggerTurn, false);
			assert.match(message.content, /"wrong branch"\. Do not launch or resume it again unless asked\./);
		}
	});

	void it("tells the parent an early stop was instructed and not to resume it", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Partial findings so far.",
				contextTokens: 182_000,
				contextWindow: 200_000,
				contextWarned: true,
			}),
		});

		const content = sent[0]?.content ?? "";
		assert.match(content, /182K\/200K tokens \(91%\) used at finish/);
		assert.match(content, /stopped early as instructed by its context-warning policy/);
		assert.match(content, /not a failure/);
		assert.match(content, /Do not resume this session/);
		assert.match(content, /launch a fresh sub-agent/i);
	});

	void it("still explains an instructed stop when usage reporting is off", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning({ reportContextUsage: false });
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Partial findings so far.",
				contextTokens: 182_000,
				contextWindow: 200_000,
				contextWarned: true,
			}),
		});

		const content = sent[0]?.content ?? "";
		assert.match(content, /stopped early as instructed by its context-warning policy/);
		assert.match(content, /Do not resume this session/);
		assert.doesNotMatch(content, /182K/);
		assert.doesNotMatch(content, /used at finish/);
	});

	void it("warns that context is spent when a failure follows the final warning", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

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
		});

		const content = sent[0]?.content ?? "";
		assert.doesNotMatch(content, /not a failure/);
		assert.match(content, /context window is spent/);
		assert.match(content, /Resume: subagent_resume with this sessionFile/);
	});

	void it("explains an instructed stop even without a usable token snapshot", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Partial findings so far.",
				contextWarned: true,
			}),
		});

		const content = sent[0]?.content ?? "";
		assert.match(content, /stopped early as instructed by its context-warning policy/);
		assert.match(content, /Do not resume this session/);
		assert.doesNotMatch(content, /used at finish/);
	});

	void it("routes detached completion through one parent-visible result", (t) => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);
		widgetManager.update();
		let rosterUpdates = 0;
		t.after(onRosterChange(() => (rosterUpdates += 1)));

		const routed = routeSubagentOutcome({
			pi,
			running,
			result: makeResult(),
		});

		assert.equal(routed.kind, "completion");
		assert.equal(routed.completed.status, "completed");
		assert.equal(routed.completed.deliveredTo, "steer");
		assert.equal(getCompletedSubagentResult(running.id)?.deliveredTo, "steer");
		assert.equal(rosterUpdates, 1);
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
		deliverCompletedSubagentResult(pi, awaited);
		assert.equal(awaited.deliveredTo, null);
		assert.equal(sent.length, 0);

		const alreadyDelivered = buildCompletedSubagentResult(makeRunning(), makeResult());
		alreadyDelivered.deliveredTo = "steer";
		deliverCompletedSubagentResult(pi, alreadyDelivered);
		assert.equal(alreadyDelivered.deliveredTo, "steer");
		assert.equal(sent.length, 0);
	});

	void it("cancels a pending shutdown timer when the child's result is routed", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { pi, sent } = recordingParent();
		let escalated = false;

		const running = makeRunning({
			shutdownTimer: setTimeout(() => {
				escalated = true;
			}, 25),
		});

		running.shutdownTimer?.unref?.();

		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult(),
		});

		assert.equal(running.shutdownTimer, undefined, "routing the result must drop the escalation handle");

		t.mock.timers.tick(40);

		assert.equal(escalated, false, "a child that delivered its result must not be killed afterwards");
		assert.equal(sent.length, 1);
	});

	void it("keeps optional delivery facts in structured completion details", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				deliveryId: "run-1-g2",
				timedOut: "timeout",
				timedOutAfter: 10,
				timeoutBlocksResume: true,
				timedOutDuring: "bash `make` (for 2m)",
				errorMessage: "provider unavailable",
			}),
		});

		assert.equal(sent.length, 1);
		assert.equal(sent[0].details.deliveryId, "run-1-g2");
		assert.equal(sent[0].details.timedOut, "timeout");
		assert.equal(sent[0].details.timedOutAfter, 10);
		assert.equal(sent[0].details.timeoutBlocksResume, true);
		assert.equal(sent[0].details.timedOutDuring, "bash `make` (for 2m)");
		assert.equal(sent[0].details.errorMessage, "provider unavailable");
	});

	void it("warns the parent that processes may still run when no budget expired", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ exitCode: 1, error: "cancelled", summary: "Subagent cancelled.", timeoutKillFailed: true }),
		});

		assert.match(sent[0].content, /could not confirm that this sub-agent's processes stopped/);
		assert.equal(sent[0].details.timeoutKillFailed, true);
		assert.equal(getCompletedSubagentResult(running.id)?.status, "cancelled");
	});

	void it("warns once for an unconfirmed stop that also hit a timeout budget", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ exitCode: 143, timedOut: "timeout", timedOutAfter: 10, timeoutKillFailed: true }),
		});

		assert.equal(sent[0].content.match(/could not confirm/g)?.length, 1);
		assert.equal(sent[0].details.timeoutKillFailed, true);
	});

	void it("renders an ordinary non-zero exit as a failed child result with its runtime", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ exitCode: 2, summary: "Child failed" }),
		});

		assert.match(sent[0].content, /^Sub-agent "Result child" failed after 3s \(exit 2\)\./);
		assert.match(sent[0].content, /Child failed/);
		assert.doesNotMatch(sent[0].content, /completed \(/);
	});

	void it("appends final child context usage after the session reference", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				contextTokens: 145_000,
				contextWindow: 200_000,
			}),
		});

		assert.match(
			sent[0].content,
			/Finished the delegated work\.\n\nSession: \/tmp\/result-child\.jsonl\nResume: subagent_resume with this sessionFile\n\nSub-agent context: 145K\/200K tokens \(72%\) used at finish\.$/,
		);
		assert.equal(sent[0].details.contextTokens, 145_000);
		assert.equal(sent[0].details.contextWindow, 200_000);
	});

	void it("keeps final context telemetry structured when the agent definition hides it from the parent message", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning({ reportContextUsage: false });
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				contextTokens: 145_000,
				contextWindow: 200_000,
			}),
		});

		assert.doesNotMatch(sent[0].content, /Sub-agent context:/);
		assert.equal(sent[0].details.contextTokens, 145_000);
		assert.equal(sent[0].details.contextWindow, 200_000);
	});

	void it("delivers salvaged child output with provider errors", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Completed the requested implementation.",
				errorMessage: "Provider unavailable",
				contextTokens: 145_000,
				contextWindow: 200_000,
			}),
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
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				summary: "Background agent exited with code 1\n\nprovider stack trace",
				summarySource: "runtime",
				errorMessage: "Provider unavailable",
			}),
		});

		assert.match(sent[0].content, /did not produce a result/);
		assert.doesNotMatch(sent[0].content, /Last output before the failure/);
		assert.doesNotMatch(sent[0].content, /provider stack trace/);
	});

	void it("derives a ping's async flag from the blocking flag when the child sets none", () => {
		const { pi, sent } = recordingParent();
		const running = makeRunning({ async: undefined, blocking: true });
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				ping: {
					name: "Result child",
					message: "Need parent input.",
				},
			}),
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
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				ping: { name: "Result child", message: "Need parent input." },
				backgroundHostFallback: "herdr-core terminal t7 reports no program pid",
			}),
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
		setRunningSubagent(running);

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
		setRunningSubagent(running);

		routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ ping: { name: "Result child", message: "Need parent input." } }),
		});

		assert.doesNotMatch(sent[0].content, /Warning|only after you have confirmed/);
		assert.equal(sent[0].details.timeoutKillFailed, undefined);
	});

	void it("leaves a ping to the awaiting caller when steering is off, and still drops the child", (t) => {
		const { pi, sent } = recordingParent();
		const running = makeRunning({ allowSteerDelivery: false });
		setRunningSubagent(running);
		widgetManager.update();
		let rosterUpdates = 0;
		t.after(onRosterChange(() => (rosterUpdates += 1)));

		const routed = routeSubagentOutcome({
			pi,
			running,
			result: makeResult({ ping: { name: "Result child", message: "Need parent input." } }),
		});

		assert.deepEqual(routed, { kind: "ping", delivered: false });
		assert.equal(sent.length, 0, "the awaiting call reports the ping, so no steer message may duplicate it");
		assert.equal(rosterUpdates, 1);
		assert.equal(getCompletedSubagentResult(running.id), undefined);
	});

	void it("names the session to resume in a ping only when the child has one", () => {
		for (const [sessionFile, expected] of [
			["/tmp/pinging-child.jsonl", true],
			[undefined, false],
		] as const) {
			const { pi, sent } = recordingParent();
			const running = makeRunning({ sessionFile: sessionFile ?? "/tmp/unused.jsonl" });
			setRunningSubagent(running);

			routeSubagentOutcome({
				pi,
				running,
				result: makeResult({ sessionFile, ping: { name: "Result child", message: "Need parent input." } }),
			});

			assert.equal(sent.length, 1);

			if (expected) {
				assert.match(
					sent[0].content,
					/Session: \/tmp\/pinging-child\.jsonl\nResume: subagent_resume with this sessionFile/,
				);
			} else {
				assert.doesNotMatch(sent[0].content, /Session:|Resume:|undefined/);
			}
		}
	});

	void it("routes child pings without caching a completed result", (t) => {
		const { pi, sent } = recordingParent();
		const running = makeRunning();
		setRunningSubagent(running);
		widgetManager.update();
		let rosterUpdates = 0;
		t.after(onRosterChange(() => (rosterUpdates += 1)));

		const routed = routeSubagentOutcome({
			pi,
			running,
			result: makeResult({
				ping: {
					name: "Result child",
					message: "Need parent input.",
				},
			}),
		});

		assert.equal(routed.kind, "ping");
		assert.equal(getCompletedSubagentResult(running.id), undefined);
		assert.equal(rosterUpdates, 1);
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
