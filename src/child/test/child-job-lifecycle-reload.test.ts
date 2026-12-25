import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { findJob } from "../../jobs/background-jobs.ts";
import { listForegroundCalls, moveForegroundCall } from "../../child-state/foreground-bash-calls.ts";
import { installChildJobLifecycle } from "../child-job-lifecycle.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../../../test/support/movable-bash-session.ts";

function jobListenerCount() {
	return globalThis.piSubagentsBackgroundJobsV1?.listeners.size ?? 0;
}

void describe("a child's job lifecycle across /reload", () => {
	void it("adds no job listener per reload, and removes the job log folder a job of before the reload made", async (t) => {
		let commandStarted!: () => void;
		const started = new Promise<void>((resolve) => (commandStarted = resolve));
		let runSettled: (() => void) | undefined;

		const h = await movableBashSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			{
				lifecycle: (pi) => void installChildJobLifecycle(pi),
				extra: [
					(pi) => {
						pi.on("tool_execution_update", (event) => {
							if (JSON.stringify(event.partialResult.content).includes("started")) commandStarted();
						});
						pi.on("agent_settled", () => runSettled?.());
					},
				],
			},
		);

		const prompting = h.session.prompt("Run it.");
		await started;
		const [call] = listForegroundCalls();

		assert.ok(call);

		const moved = await moveForegroundCall({
			callId: call.callId,
			runId: call.runId,
			invocation: call.invocation,
			actor: { by: "operator" },
		});

		assert.ok(moved.moved, JSON.stringify(moved));
		await prompting;
		const job = findJob(moved.jobId);

		assert.ok(job);
		const reportAnswered = new Promise<void>((resolve) => (runSettled = resolve));
		h.release("go");
		await reportAnswered;
		assert.equal(job.state, "exited");
		const listeners = jobListenerCount();

		await h.session.reload();
		await h.session.reload();
		assert.equal(jobListenerCount(), listeners, "a reload releases the replaced lifecycle's job listener");
		assert.ok(existsSync(dirname(job.logPath)), "the folder lives until the session's end");
		await h.stop();
		assert.equal(existsSync(dirname(job.logPath)), false, "the session's end removes the folder of a job it inherited");
	});
});
