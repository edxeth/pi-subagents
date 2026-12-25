import { describe, it } from "node:test";
import type { ExtensionEvent } from "@earendil-works/pi-coding-agent";
import { findJob } from "../background-jobs.ts";
import { requestSubagentBatchStop, resetSubagentBatchStopRequest } from "../../child-run/coordinator-turn-stop.ts";
import { moveForegroundCall } from "../../child-state/foreground-bash-calls.ts";
import { installChildJobLifecycle } from "../../child/child-job-lifecycle.ts";
import { assert, waitUntil } from "../../../test/support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const WAIT_MS = 10_000;

void describe("moves after a coordinator-only turn stop (ADR 0011)", () => {
	void it("keeps moves open: a later run's bash call still moves to the background", async (t) => {
		const h = await movableBashSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			{ lifecycle: (pi) => void installChildJobLifecycle(pi) },
		);

		requestSubagentBatchStop();

		try {
			// WARNING: SAFETY: older Pi versions emit the coordinator-only session_shutdown without a reason, and the handlers accept that shape.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the legacy shape predates the required reason field.
			await h.session.extensionRunner.emit({ type: "session_shutdown" } as Extract<
				ExtensionEvent,
				{ type: "session_shutdown" }
			>);
		} finally {
			resetSubagentBatchStopRequest();
		}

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
	});
});
