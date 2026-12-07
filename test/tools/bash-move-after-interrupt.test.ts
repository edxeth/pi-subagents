import { describe, it } from "node:test";
import { findJob } from "../../src/runtime/background-jobs.ts";
import { readJsonString } from "../../src/session/session-json.ts";
import { assert, waitUntil } from "../support/index.ts";
import { backgroundLetterChild } from "../support/background-letter-child.ts";
import { bashCall, done, waitingCommand } from "../support/movable-bash-session.ts";

const WAIT_MS = 10_000;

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
		const job = findJob(readJsonString(moved.jobId) ?? "");

		assert.ok(job, JSON.stringify(moved));
		await waitUntil(() => h.requests.length === 2, "the stall call after the move", WAIT_MS);
		const interrupt = h.send({ kind: "interrupt", body: "Stop waiting, report instead." });

		assert.match((await h.receipt(interrupt.id)).detail, /^stopping its run to read this/);
		await waitUntil(() => h.requests.length === 3, "the run the interrupt started", WAIT_MS);
		await prompting;
		await h.session.waitForIdle();
		assert.equal(job.state, "running", "the interrupt did not stop the moved command");
		h.release("go");
		await waitUntil(() => job.state === "exited", "the job's end", WAIT_MS);
		await waitUntil(() => h.customMessages("background_command_exit").length > 0, "the exit message", WAIT_MS);
		assert.match(h.customMessages("background_command_exit")[0] ?? "", /exited 5 after/);
	});
});
