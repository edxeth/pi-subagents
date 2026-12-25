import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { findJob } from "../../background-jobs.ts";
import { moveForegroundCall } from "../../../child-state/foreground-bash-calls.ts";
import { installChildJobLifecycle } from "../child-job-lifecycle.ts";
import { assert, describe, it, waitUntil } from "../../../../test/support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../../../../test/support/movable-bash-session.ts";

const WAIT_MS = 10_000;

function jobListenerCount() {
	return globalThis.piSubagentsBackgroundJobsV1?.listeners.size ?? 0;
}

void describe("a child's job lifecycle across /reload", () => {
	void it("adds no job listener per reload, and removes the job log folder a job of before the reload made", async (t) => {
		const h = await movableBashSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			{ lifecycle: (pi) => void installChildJobLifecycle(pi) },
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);
		await h.output(call.callId, "started");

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
		h.release("go");
		await waitUntil(() => job.state === "exited", "the moved job's end", WAIT_MS);
		const listeners = jobListenerCount();

		await h.session.reload();
		await h.session.reload();
		assert.equal(jobListenerCount(), listeners, "a reload releases the replaced lifecycle's job listener");
		assert.ok(existsSync(dirname(job.logPath)), "the folder lives until the session's end");
		await h.stop();
		assert.equal(existsSync(dirname(job.logPath)), false, "the session's end removes the folder of a job it inherited");
	});
});
