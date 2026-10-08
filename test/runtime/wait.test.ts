import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { recordingParent } from "./parent-messages.ts";
import { detailsOf, textOf } from "./report-details.ts";
import {
	afterEach,
	assert,
	describe,
	getCompletedSubagentResultForTest,
	it,
	resetSubagentStateForTest,
	routeDetachedSubagentCompletionForTest,
	setRunningSubagentForTest,
	sleep,
	waitForSubagentForTest,
} from "../support/index.ts";

function waitForResult(result: SubagentResult, reportContextUsage?: boolean) {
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
	};

	setRunningSubagentForTest(running);

	return waitForSubagentForTest({ id: running.id });
}

void describe("subagent wait behavior", () => {
	afterEach(() => {
		resetSubagentStateForTest();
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
		assert.match(text, /Last output before the failure \(may be incomplete/);
		assert.match(text, /Implemented the requested fix\./);
		assert.doesNotMatch(text, /did not produce a result/);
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
			/Resume: pi --session \/tmp\/context-child\.jsonl\n\nSub-agent context: 145K\/200K tokens \(72%\) used at finish\.$/,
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

	void it("includes the child message in ping results", async () => {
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
		assert.match(text, /Message from the subagent:\nWhich API version should I use\?/);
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
		await sleep(0);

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
		await sleep(0);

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
		// An awaited-but-undelivered cache entry belongs to another sync call.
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
		await sleep(0);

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
		// Neither the command nor the path: both let a model route around the
		// guard with bash. The operator still gets the path from details.
		assert.doesNotMatch(text, /Session: \/tmp\/warned-child\.jsonl/);
		assert.doesNotMatch(text, /Resume: pi --session/);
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
		// The context is spent, but a provider error is often transient, so the
		// parent keeps the cheap retry and is told which option is usually better.
		assert.match(text, /context window is spent/);
		assert.match(text, /fresh subagent is usually better/);
		assert.match(text, /Resume: pi --session/);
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
