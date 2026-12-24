import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { recordingParent } from "../support/parent-messages.ts";
import { getToolWaitSignal } from "../../src/launch/tool/subagent-batch-launch.ts";
import { runningSubagents } from "../../src/child-run/state.ts";
import { holdTestInterrupt } from "../support/pending-interrupt.ts";
import { detailsOf, textOf } from "../support/report-details.ts";
import { afterEach, assert, describe, it, waitUntil } from "../support/index.ts";
import {
	getCompletedSubagentResultForTest,
	resetSubagentStateForTest,
	routeDetachedSubagentCompletionForTest,
	setRunningSubagentForTest,
	shutdownSubagentsForTest,
	waitForSubagentForTest,
} from "../support/project.ts";

function waitForResult(
	result: SubagentResult,
	reportContextUsage?: boolean,
	runningOverrides: Partial<RunningSubagent> = {},
) {
	const running: RunningSubagent = {
		id: `child-wait-${Math.random()}`,
		name: result.name,
		task: result.task,
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		reportContextUsage,
		startTime: Date.now(),
		sessionFile: result.sessionFile ?? "/tmp/wait-child.jsonl",
		completionPromise: Promise.resolve(result),
		...runningOverrides,
	};

	setRunningSubagentForTest(running);

	return waitForSubagentForTest({ id: running.id });
}

function countActiveTimers() {
	return process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
}

function pendingChild(id: string) {
	let resolveCompletion!: (result: SubagentResult) => void;

	const completionPromise = new Promise<SubagentResult>((resolve) => {
		resolveCompletion = resolve;
	});

	const running: RunningSubagent = {
		id,
		name: "Closing child",
		task: "Outlive the wait",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "continue",
		startTime: Date.now(),
		sessionFile: `/tmp/${id}.jsonl`,
		completionPromise,
	};

	const finish = () =>
		resolveCompletion({
			name: running.name,
			task: running.task,
			summary: "Finished later.",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 4,
		});

	return { running, finish };
}

void describe("subagent wait behavior", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("exposes watcher reap provenance without changing completion status", async () => {
		const waited = await waitForResult({
			name: "Reaped child",
			task: "Finish work",
			summary: "Watcher notice.\n\nFinal report.",
			summarySource: "watcher-reaped",
			exitCode: 0,
			elapsed: 2,
		});

		assert.equal(detailsOf(waited).summarySource, "watcher-reaped");
		assert.equal(detailsOf(waited).status, "completed");
		assert.match(textOf(waited), /Watcher notice/);
	});

	void it("includes salvaged child output in provider error results", async () => {
		const waited = await waitForResult({
			name: "Failed child",
			task: "Finish work",
			summary: "Implemented the requested fix.",
			summarySource: "subagent",
			sessionFile: "/tmp/failed-child.jsonl",
			exitCode: 0,
			elapsed: 2,
			errorMessage: "Provider unavailable",
		});

		const text = textOf(waited);
		assert.match(
			text,
			/^Sub-agent "Failed child" failed after \d+s? .*\(provider\/agent error — auto-retry exhausted\)\./,
		);
		assert.match(text, /Last output before the failure \(may be incomplete/);
		assert.match(text, /Implemented the requested fix\./);
		assert.doesNotMatch(text, /did not produce a result/);
		assert.equal(detailsOf(waited).errorMessage, "Provider unavailable");
	});

	void it("carries the verified-run delivery id of an awaited result into its details", async () => {
		const waited = await waitForResult({
			name: "Verified child",
			task: "Finish work",
			summary: "Verified result.",
			summarySource: "subagent",
			sessionFile: "/tmp/verified-child.jsonl",
			exitCode: 0,
			elapsed: 2,
			deliveryId: "run-7-g2",
		});

		assert.equal(detailsOf(waited).deliveryId, "run-7-g2");
	});

	void it("appends final child context usage to awaited results", async () => {
		const waited = await waitForResult({
			name: "Context child",
			task: "Finish work",
			summary: "Implemented the requested fix.",
			summarySource: "subagent",
			sessionFile: "/tmp/context-child.jsonl",
			exitCode: 0,
			elapsed: 2,
			contextTokens: 145_000,
			contextWindow: 200_000,
		});

		const text = textOf(waited);
		assert.match(
			text,
			/Session: \/tmp\/context-child\.jsonl\nResume: subagent_resume with this sessionFile\n\nSub-agent context: 145K\/200K tokens \(72%\) used at finish\.$/,
		);
		assert.equal(detailsOf(waited).contextTokens, 145_000);
		assert.equal(detailsOf(waited).contextWindow, 200_000);
	});

	void it("keeps awaited context telemetry structured when the agent definition hides it from the parent result", async () => {
		const waited = await waitForResult(
			{
				name: "Quiet context child",
				task: "Finish work",
				summary: "Implemented the requested fix.",
				summarySource: "subagent",
				sessionFile: "/tmp/quiet-context-child.jsonl",
				exitCode: 0,
				elapsed: 2,
				contextTokens: 145_000,
				contextWindow: 200_000,
			},
			false,
		);

		const text = textOf(waited);
		assert.doesNotMatch(text, /Sub-agent context:/);
		assert.equal(detailsOf(waited).contextTokens, 145_000);
		assert.equal(detailsOf(waited).contextWindow, 200_000);
	});

	void it("classifies an awaited enforced timeout wrap-up", async () => {
		const waited = await waitForResult({
			name: "Wrap-up child",
			task: "Finish work",
			summary: "Reported the committed portion.",
			summarySource: "subagent",
			sessionFile: "/tmp/wrap-up-child.jsonl",
			exitCode: 0,
			elapsed: 36,
			timeoutWrapUp: { kind: "timeout", seconds: 60, threshold: 50 },
		});

		const text = textOf(waited);
		assert.match(text, /completed its time-limit wrap-up/);
		assert.match(text, /interrupted its active operation at 50% of its whole-run limit/);
		assert.match(text, /Reported the committed portion/);
		assert.deepEqual(detailsOf(waited).timeoutWrapUp, {
			kind: "timeout",
			seconds: 60,
			threshold: 50,
		});
	});

	void it("warns an awaiting parent that processes may still run when no budget expired", async () => {
		const waited = await waitForResult({
			name: "Unconfirmed child",
			task: "Finish work",
			summary: "Subagent cancelled, but its process group could not be confirmed stopped.",
			summarySource: "runtime",
			sessionFile: "/tmp/unconfirmed-child.jsonl",
			exitCode: 1,
			error: "cancelled",
			elapsed: 2,
			timeoutKillFailed: true,
		});

		assert.match(textOf(waited), /could not confirm that this sub-agent's processes stopped/);
		assert.equal(detailsOf(waited).timeoutKillFailed, true);
		assert.equal(detailsOf(waited).status, "cancelled");
	});

	void it("reports no result when a provider error has only watcher fallback output", async () => {
		const waited = await waitForResult({
			name: "Failed child",
			task: "Finish work",
			summary: "Background agent exited without output",
			summarySource: "runtime",
			sessionFile: "/tmp/failed-child.jsonl",
			exitCode: 1,
			elapsed: 2,
			errorMessage: "Provider unavailable",
		});

		const text = textOf(waited);
		assert.match(text, /The subagent did not produce a result\./);
		assert.doesNotMatch(text, /Last output before the failure/);
	});

	for (const { ending, error, headline } of [
		{ ending: "failed", error: undefined, headline: /^Sub-agent "Ended child" failed after 2m 10s \(exit 1\)\./ },
		{
			ending: "cancelled",
			error: "cancelled",
			headline: /^Sub-agent "Ended child" was cancelled after 2m 10s \(exit 1\)\./,
		},
	]) {
		void it(`tells an awaiting parent how long a ${ending} child ran`, async () => {
			const waited = await waitForResult({
				name: "Ended child",
				task: "Finish work",
				summary: "Stopped early",
				exitCode: 1,
				error,
				elapsed: 130,
			});

			assert.match(textOf(waited), headline);
		});
	}

	void it("includes the child message and its runtime in ping results", async () => {
		const waited = await waitForResult({
			name: "Ping child",
			task: "Investigate",
			summary: "",
			sessionFile: "/tmp/ping-child.jsonl",
			exitCode: 0,
			elapsed: 1,
			ping: { name: "Ping child", message: "Which API version should I use?" },
		});

		const text = textOf(waited);
		assert.match(text, /^Sub-agent "Ping child" requested help and exited after 1s\./);
		assert.match(text, /Message from the subagent:\nWhich API version should I use\?/);
		assert.equal(detailsOf(waited).async, true, "a child launched without an explicit flag is async");
	});

	void it("offers no resume for a ping whose child kept no session file", async () => {
		const waited = await waitForResult({
			name: "Ping child",
			task: "Investigate",
			summary: "",
			exitCode: 0,
			elapsed: 1,
			ping: { name: "Ping child", message: "Which API version should I use?" },
		});

		const text = textOf(waited);
		assert.match(text, /It kept no session file, so it cannot be resumed; launch a new subagent\./);
		assert.doesNotMatch(text, /subagent_resume|\(missing\)/);
		assert.match(text, /Message from the subagent:\nWhich API version should I use\?/);
	});

	void it("reports a ping from a child that was launched synchronously as not async", async () => {
		const waited = await waitForResult(
			{
				name: "Ping child",
				task: "Investigate",
				summary: "",
				sessionFile: "/tmp/ping-child.jsonl",
				exitCode: 0,
				elapsed: 1,
				ping: { name: "Ping child", message: "Which API version should I use?" },
			},
			undefined,
			{ async: false },
		);

		assert.equal(detailsOf(waited).async, false);
	});

	void it("keeps a ping whose child could not be confirmed stopped, and qualifies the resume", async () => {
		const waited = await waitForResult({
			name: "Ping child",
			task: "Investigate",
			summary: "Subagent cancelled, but its process group could not be confirmed stopped.",
			summarySource: "runtime",
			sessionFile: "/tmp/ping-child.jsonl",
			exitCode: 1,
			error: "cancelled",
			elapsed: 1,
			outputTokens: 42,
			timeoutKillFailed: true,
			ping: { name: "Ping child", message: "Which API version should I use?" },
		});

		const text = textOf(waited);
		assert.match(text, /Message from the subagent:\nWhich API version should I use\?/);
		assert.match(text, /could not confirm that this sub-agent's processes stopped/);
		assert.match(text, /Resume this session only after you have confirmed those old processes stopped/);
		assert.equal(detailsOf(waited).status, "pinged");
		assert.equal(detailsOf(waited).timeoutKillFailed, true);
		assert.equal(detailsOf(waited).message, "Which API version should I use?");
	});

	void it("warns in an awaited help request that the child's last run was a plain process", async () => {
		const waited = await waitForResult({
			name: "Ping child",
			task: "Investigate",
			summary: "",
			sessionFile: "/tmp/ping-child.jsonl",
			exitCode: 0,
			elapsed: 1,
			ping: { name: "Ping child", message: "Which API version should I use?" },
			backgroundHostFallback: "herdr-core terminal t7 reports no program pid",
		});

		assert.match(
			textOf(waited),
			/Which API version should I use\?\n\nWarning: background sub-agent ".*" runs as a plain process, not in a herdr-core terminal: herdr-core terminal t7 reports no program pid\./,
		);
		assert.match(detailsOf(waited).message ?? "", /runs as a plain process, not in a herdr-core terminal/);
	});

	void it("adds no cleanup warning to an ordinary awaited ping", async () => {
		const waited = await waitForResult({
			name: "Ping child",
			task: "Investigate",
			summary: "",
			sessionFile: "/tmp/ping-child.jsonl",
			exitCode: 0,
			elapsed: 1,
			ping: { name: "Ping child", message: "Which API version should I use?" },
		});

		assert.doesNotMatch(textOf(waited), /Warning|only after you have confirmed/);
		assert.equal(detailsOf(waited).timeoutKillFailed, undefined);
	});

	void it("returns cached result when wait follows steer delivery", async () => {
		const { pi, sent } = recordingParent();

		const running: RunningSubagent = {
			id: "child-wait-2",
			name: "Already delivered child",
			task: "Too late",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-2.jsonl",
		};

		routeDetachedSubagentCompletionForTest(pi, running, {
			name: running.name,
			task: running.task,
			summary: "Detached completion summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 1,
		});

		const waited = await waitForSubagentForTest({ id: running.id });
		assert.equal(sent.length, 1);
		assert.equal(detailsOf(waited).id, running.id);
		assert.equal(detailsOf(waited).name, running.name);
		assert.equal(detailsOf(waited).status, "completed");
		assert.equal(detailsOf(waited).deliveryState, "awaited");
		assert.equal(detailsOf(waited).exitCode, 0);
	});

	void it("returns pending on wait timeout and restores detached delivery", async () => {
		const { pi, sent } = recordingParent();
		let resolveCompletion!: (result: SubagentResult) => void;

		const completionPromise = new Promise<SubagentResult>((resolve) => {
			resolveCompletion = resolve;
		});

		const running: RunningSubagent = {
			id: "child-wait-3",
			name: "Slow child",
			task: "Still running",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-3.jsonl",
			completionPromise,
		};

		setRunningSubagentForTest(running);
		void completionPromise.then((result) => routeDetachedSubagentCompletionForTest(pi, running, result));

		const waited = await waitForSubagentForTest({
			id: running.id,
			timeout: 0.01,
			onTimeout: "detach",
		});

		assert.equal(detailsOf(waited).status, "pending");
		assert.equal(detailsOf(waited).deliveryState, "detached");
		assert.equal(running.deliveryState, "detached");

		resolveCompletion({
			name: running.name,
			task: running.task,
			summary: "Late completion summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 3,
		});
		await waitUntil(() => sent.length > 0, "the late result's delivery", 5000);

		assert.equal(sent.length, 1);
		assert.equal(sent[0].details.id, running.id);
		assert.equal(sent[0].details.deliveryState, "detached");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "steer");
	});

	void it("returns timeout errors for wait and restores detached delivery", async () => {
		const { pi, sent } = recordingParent();
		let resolveCompletion!: (result: SubagentResult) => void;

		const completionPromise = new Promise<SubagentResult>((resolve) => {
			resolveCompletion = resolve;
		});

		const running: RunningSubagent = {
			id: "child-wait-timeout-error",
			name: "Timeout child",
			task: "Miss the deadline",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-timeout-error.jsonl",
			completionPromise,
		};

		setRunningSubagentForTest(running);
		void completionPromise.then((result) => routeDetachedSubagentCompletionForTest(pi, running, result));

		const waited = await waitForSubagentForTest({
			id: running.id,
			timeout: 0.01,
		});

		assert.equal(detailsOf(waited).error, "timeout");
		assert.equal(running.deliveryState, "detached");
		assert.equal(running.resultOwner, undefined);

		resolveCompletion({
			name: running.name,
			task: running.task,
			summary: "Late timeout summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 7,
		});
		await waitUntil(() => sent.length > 0, "the late result's delivery", 5000);

		assert.equal(sent.length, 1);
		assert.equal(sent[0].details.id, running.id);
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "steer");
	});

	void it("refuses to wait on a running child another synchronization call owns", async () => {
		const running: RunningSubagent = {
			id: "child-wait-owned",
			name: "Owned child",
			task: "Owned work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-owned.jsonl",
			completionPromise: Promise.resolve({
				name: "Owned child",
				task: "Owned work",
				summary: "done",
				sessionFile: "/tmp/child-wait-owned.jsonl",
				exitCode: 0,
				elapsed: 1,
			}),
			resultOwner: { kind: "wait", ownerId: "wait:other-call" },
		};

		setRunningSubagentForTest(running);

		const waited = await waitForSubagentForTest({ id: running.id });

		assert.equal(detailsOf(waited).error, "already_owned");
		assert.equal(detailsOf(waited).id, running.id);
		assert.equal(running.resultOwner?.ownerId, "wait:other-call", "the losing call must not steal ownership");
	});

	void it("refuses to wait on a cached result another call owns", async () => {
		const { pi } = recordingParent();

		const running: RunningSubagent = {
			id: "child-wait-cached-owned",
			name: "Cached owned child",
			task: "Cached work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-cached-owned.jsonl",
		};

		setRunningSubagentForTest(running);
		routeDetachedSubagentCompletionForTest(pi, running, {
			name: "Cached owned child",
			task: "Cached work",
			summary: "already finished elsewhere",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 3,
		});

		const cached = getCompletedSubagentResultForTest(running.id);
		assert.ok(cached, "the routed completion must be cached");
		cached.deliveryState = "awaited";
		cached.deliveredTo = null;

		const waited = await waitForSubagentForTest({ id: running.id });

		assert.equal(detailsOf(waited).error, "already_owned");
		assert.equal(cached.deliveryState, "awaited", "the losing call must not flip delivery state");
	});

	void it("reports ambiguity instead of guessing between same-named completed children", async () => {
		const { pi } = recordingParent();

		for (const id of ["dup-wait-a", "dup-wait-b"]) {
			const running: RunningSubagent = {
				id,
				name: "Duplicate child",
				task: "Duplicated work",
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				startTime: Date.now(),
				sessionFile: `/tmp/${id}.jsonl`,
			};

			setRunningSubagentForTest(running);
			routeDetachedSubagentCompletionForTest(pi, running, {
				name: "Duplicate child",
				task: "Duplicated work",
				summary: `finished as ${id}`,
				sessionFile: running.sessionFile,
				exitCode: 0,
				elapsed: 1,
			});
		}

		const waited = await waitForSubagentForTest({ id: "Duplicate child" });

		assert.equal(detailsOf(waited).error, "not_found");
		assert.match(textOf(waited), /Multiple completed subagents match/);
	});

	for (const interrupted of [false, true]) {
		void it(`${interrupted ? "stops" : "keeps"} a synchronous child when its call is aborted ${interrupted ? "by a parent's interrupt" : "by Escape"} (plan section 4)`, async () => {
			const { running, finish } = pendingChild(`child-sync-${interrupted}`);
			running.async = false;
			setRunningSubagentForTest(running);
			const toolCall = new AbortController();
			const waitPromise = waitForSubagentForTest({ id: running.id }, getToolWaitSignal(running, toolCall.signal));

			if (interrupted) holdTestInterrupt();
			toolCall.abort();

			if (!interrupted) finish();
			const waited = await waitPromise;

			assert.equal(detailsOf(waited).error, interrupted ? "interrupted" : undefined, textOf(waited));
			assert.equal(runningSubagents.has(running.id), !interrupted, "only the interrupt stops the child");
		});
	}

	void it("releases awaited children back to steer when wait is interrupted", async () => {
		const { pi, sent } = recordingParent();
		let resolveCompletion!: (result: SubagentResult) => void;

		const completionPromise = new Promise<SubagentResult>((resolve) => {
			resolveCompletion = resolve;
		});

		const running: RunningSubagent = {
			id: "child-wait-interrupt-1",
			name: "Interrupted wait child",
			task: "Resume detached delivery",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-interrupt-1.jsonl",
			completionPromise,
		};

		setRunningSubagentForTest(running);
		void completionPromise.then((result) => routeDetachedSubagentCompletionForTest(pi, running, result));

		const abort = new AbortController();
		const waitPromise = waitForSubagentForTest({ id: running.id }, abort.signal);
		assert.equal(running.deliveryState, "awaited");

		abort.abort();
		const waited = await waitPromise;
		assert.equal(detailsOf(waited).error, "interrupted");
		assert.equal(running.deliveryState, "detached");
		assert.equal(running.resultOwner, undefined);

		resolveCompletion({
			name: running.name,
			task: running.task,
			summary: "Interrupted wait summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 8,
		});
		await waitUntil(() => sent.length > 0, "the late result's delivery", 5000);

		assert.equal(sent.length, 1);
		assert.equal(sent[0].options?.deliverAs, "steer");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "steer");
	});

	void it("explains a context-driven stop and withholds the resume command", async () => {
		const waited = await waitForResult({
			name: "Warned child",
			task: "Finish work",
			summary: "Partial findings.",
			summarySource: "subagent",
			sessionFile: "/tmp/warned-child.jsonl",
			exitCode: 0,
			elapsed: 2,
			contextTokens: 182_000,
			contextWindow: 200_000,
			contextWarned: true,
		});

		const text = textOf(waited);
		assert.match(text, /stopped early as instructed by its context-warning policy/);
		assert.doesNotMatch(text, /Session: \/tmp\/warned-child\.jsonl/);
		assert.doesNotMatch(text, /Resume:/);
	});

	void it("does not call a provider failure an expected wrap-up", async () => {
		const waited = await waitForResult({
			name: "Warned failed child",
			task: "Finish work",
			summary: "Background agent exited with code 1",
			summarySource: "runtime",
			sessionFile: "/tmp/warned-failed-child.jsonl",
			exitCode: 1,
			elapsed: 2,
			errorMessage: "Provider unavailable",
			contextExhausted: true,
		});

		const text = textOf(waited);
		assert.doesNotMatch(text, /not a failure/);
		assert.match(text, /context window is spent/);
		assert.match(text, /fresh subagent is usually better/);
		assert.match(text, /Resume: subagent_resume with this sessionFile/);
	});

	for (const [label, timedOut, headline] of [
		["whole-run budget", "timeout", /ran out of time[^]*for the whole run/],
		["idle budget", "idle-timeout", /stopped producing output[^]*without output/],
	] as const) {
		void it(`reports an awaited ${label} kill as a stop, not as a completion`, async () => {
			const waited = await waitForResult({
				name: "Killed child",
				task: "Finish work",
				summary: "Half the work.",
				summarySource: "subagent",
				sessionFile: "/tmp/killed-child.jsonl",
				exitCode: 1,
				elapsed: 90,
				timedOut,
				timedOutAfter: 900,
			});

			const text = textOf(waited);
			assert.match(text, headline);
			assert.match(text, /Half the work\./);
			assert.doesNotMatch(text, /completed \(/);
			assert.equal(detailsOf(waited).timedOut, timedOut);
			assert.equal(detailsOf(waited).timedOutAfter, 900);
		});
	}

	void it("leaves no wait-timeout timer behind once the child's result arrives", async () => {
		const timersBefore = countActiveTimers();

		const running: RunningSubagent = {
			id: "child-wait-long-timeout",
			name: "Long wait child",
			task: "Finish fast",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-long-timeout.jsonl",
			completionPromise: Promise.resolve({
				name: "Long wait child",
				task: "Finish fast",
				summary: "Done early.",
				sessionFile: "/tmp/child-wait-long-timeout.jsonl",
				exitCode: 0,
				elapsed: 1,
			}),
		};

		setRunningSubagentForTest(running);

		const waited = await waitForSubagentForTest({ id: running.id, timeout: 5 });

		assert.equal(detailsOf(waited).status, "completed");
		assert.equal(countActiveTimers(), timersBefore, "the wait timeout must not outlive the wait");
	});

	void it("refuses to wait on a running child that has no completion tracking", async () => {
		const running: RunningSubagent = {
			id: "child-wait-untracked",
			name: "Untracked child",
			task: "Untracked work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-untracked.jsonl",
		};

		setRunningSubagentForTest(running);

		const waited = await waitForSubagentForTest({ id: running.id });

		assert.equal(detailsOf(waited).error, "not_found");
		assert.equal(detailsOf(waited).id, running.id);
		assert.match(textOf(waited), /missing completion tracking/);
		assert.equal(running.resultOwner, undefined, "a refused wait must not claim the child");
		assert.equal(running.deliveryState, "detached");
	});

	void describe("a wait that gives up after parent shutdown cleared its claim", () => {
		void it("does not re-enable steer delivery for a child that parent shutdown closed", async () => {
			const { running } = pendingChild("child-wait-closed");
			setRunningSubagentForTest(running);

			const waiting = waitForSubagentForTest({ id: running.id, timeout: 0.05, onTimeout: "detach" });
			await shutdownSubagentsForTest();
			const waited = await waiting;

			assert.equal(detailsOf(waited).status, "pending");
			assert.equal(running.allowSteerDelivery, false, "shutdown forbids steering a closing parent");
			assert.equal(running.resultOwner, undefined);
		});

		void it("leaves a child that the session re-registered without a claim unclaimed", async () => {
			const { running } = pendingChild("child-wait-reregistered");
			setRunningSubagentForTest(running);

			const waiting = waitForSubagentForTest({ id: running.id, timeout: 0.05, onTimeout: "detach" });
			await shutdownSubagentsForTest();
			setRunningSubagentForTest(running);
			const waited = await waiting;

			assert.equal(detailsOf(waited).status, "pending");
			assert.equal(running.resultOwner, undefined);
			assert.equal(running.allowSteerDelivery, false);
		});

		void it("keeps the claim of a later wait on the same child", async () => {
			const { running, finish } = pendingChild("child-wait-reclaimed");
			setRunningSubagentForTest(running);

			const first = waitForSubagentForTest({ id: running.id, timeout: 0.05, onTimeout: "detach" });
			await shutdownSubagentsForTest();
			setRunningSubagentForTest(running);
			const second = waitForSubagentForTest({ id: running.id });
			const claim = running.resultOwner;
			assert.ok(claim, "the later wait must have claimed the child");

			assert.equal(detailsOf(await first).status, "pending");
			assert.deepEqual(running.resultOwner, claim, "the earlier wait must not release the later claim");
			assert.equal(running.deliveryState, "awaited");
			assert.equal(running.allowSteerDelivery, false);

			finish();
			const completed = await second;
			assert.equal(detailsOf(completed).status, "completed");
			assert.match(textOf(completed), /Finished later\./);
		});
	});

	void it("still offers resume for an unwarned child that failed without output", async () => {
		const waited = await waitForResult({
			name: "Failed child",
			task: "Finish work",
			summary: "Background agent exited with code 1",
			summarySource: "runtime",
			sessionFile: "/tmp/plain-failed-child.jsonl",
			exitCode: 1,
			elapsed: 2,
			errorMessage: "Provider unavailable",
		});

		const text = textOf(waited);
		assert.match(text, /resume the session with subagent_resume/);
	});
});
