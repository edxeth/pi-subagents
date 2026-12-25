import { describe, it } from "node:test";
import { findJob } from "../background-jobs.ts";
import { moveForegroundCall } from "../../child-state/foreground-bash-calls.ts";
import { assert } from "../../../test/support/index.ts";
import { jobsReach } from "../../../test/support/job-waits.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../../../test/support/movable-bash-session.ts";

void describe("a moved command across /reload (ADR 0011, plan risk 3)", () => {
	void it("keeps running through /reload, and its exit message reaches the reloaded session", async (t) => {
		const h = await movableBashSession(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go", 7))] : done(),
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);

		const moved = await moveForegroundCall({
			callId: call.callId,
			runId: call.runId,
			invocation: call.invocation,
			actor: { by: "operator" },
		});

		assert.ok(moved.moved, JSON.stringify(moved));
		await prompting;
		await h.session.reload();
		const job = findJob(moved.jobId);

		assert.equal(job?.state, "running", "the reload did not stop the command");
		h.release("go");
		await jobsReach(() => job?.state === "exited");
		await h.until(() => h.customMessages("background_command_exit").length > 0);
		assert.match(h.customMessages("background_command_exit")[0] ?? "", /exited 7 after/);
	});
});
