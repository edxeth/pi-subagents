import { afterEach, describe, it } from "node:test";
import { findJob } from "../background-jobs.ts";
import { onDurableHoldStart } from "../../child-run/durable-turn.ts";
import { moveForegroundCall } from "../../child-state/foreground-bash-calls.ts";
import { assert } from "../../../test/support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const OPERATOR = { by: "operator" as const };

afterEach(() => {
	delete process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN;
});

void describe("a moved command in a pi -p session (ADR 0011)", () => {
	void it("holds the run until the job's exit message, which continues it", async (t) => {
		const h = await movableBashSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go", 5))] : done()),
			{ mode: "print" },
		);

		let holding = false;

		const stopListening = onDurableHoldStart(() => {
			holding = true;
			h.release("go");
		});

		t.after(stopListening);
		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);
		await h.output(call.callId, "started");

		const moved = await moveForegroundCall({
			callId: call.callId,
			runId: call.runId,
			invocation: call.invocation,
			actor: OPERATOR,
		});

		assert.ok(moved.moved);
		await prompting;
		assert.equal(holding, true, "the run held for the moved job");
		assert.equal(findJob(moved.jobId)?.exitCode, 5);
		assert.equal(h.requests.length, 3, "the exit message continued the run with one more model request");
		assert.match(JSON.stringify(h.requests[2]?.messages.at(-1)), /Background job .* exited 5 after/);
	});

	void it("refuses the move when the durable turn is off, and the call ends in the foreground", async (t) => {
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";

		const h = await movableBashSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			{ mode: "print" },
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);

		const moved = await moveForegroundCall({
			callId: call.callId,
			runId: call.runId,
			invocation: call.invocation,
			actor: OPERATOR,
		});

		assert.deepEqual(moved, {
			moved: false,
			reason:
				"this pi -p session has its durable turn turned off (PI_SUBAGENT_DISABLE_DURABLE_TURN=1), so it would end before a moved command",
		});
		h.release("go");
		await prompting;
		assert.equal(h.results()[0]?.text, "started\nfinished\n");
	});
});
