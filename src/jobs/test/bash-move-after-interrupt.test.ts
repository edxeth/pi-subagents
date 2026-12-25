import { describe, it } from "node:test";
import { findJob } from "../background-jobs.ts";
import { assert } from "../../../test/support/index.ts";
import { jobsReach } from "../../../test/support/job-waits.ts";
import { backgroundLetterChild } from "../../../test/support/background-letter-child.ts";
import { bashCall, done, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const stall = { type: "toolCall" as const, id: "call-2", name: "stall", arguments: {} };

void describe("an interrupt after a background move (ADR 0011, plan risk 6)", () => {
	void it("stops the child's later call but not the moved command, whose exit message arrives later", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go", 5))] : index === 1 ? [stall] : done(),
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		const move = h.send({ body: "" });
		const moved = await h.moveReceipt(move.id);

		assert.ok(moved.kind === "moved", JSON.stringify(moved));
		const job = findJob(moved.jobId);

		assert.ok(job, JSON.stringify(moved));
		await h.until(() => h.requests.length === 2);
		const interrupt = h.send({ kind: "interrupt", body: "Stop waiting, report instead." });

		assert.match((await h.receipt(interrupt.id)).detail, /^stopping its run to read this/);
		await h.until(() => h.requests.length === 3);
		await prompting;
		await h.session.waitForIdle();
		assert.equal(job.state, "running", "the interrupt did not stop the moved command");
		h.release("go");
		await jobsReach(() => job.state === "exited");
		await h.until(() => h.customMessages("background_command_exit").length > 0);
		assert.match(h.customMessages("background_command_exit")[0] ?? "", /exited 5 after/);
	});
});
