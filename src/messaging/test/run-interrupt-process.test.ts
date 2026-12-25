import type { TestContext } from "node:test";
import { awaitInterruptAck } from "../interrupt-ack.ts";
import { readReceiptState } from "../receipt-state.ts";
import { sendLetter } from "../message-sender.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { CONTINUED_REPLY, type InterruptChild, startInterruptChild } from "../../../test/support/interrupt-child.ts";

const STOP_POLL_MS = 50;

const BODY = "Stop waiting for the build; check the lint output instead.";

async function interrupt(t: TestContext, child: InterruptChild) {
	await child.untilStalled();
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

	try {
		return await sendLetter(
			{ label: "scout", inbox: child.inbox },
			{ inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() },
			{ kind: "interrupt", body: BODY, replyTo: undefined },
		);
	} finally {
		t.mock.timers.reset();
	}
}

async function untilStopRecorded(child: InterruptChild, letterId: string) {
	const ack = await awaitInterruptAck(child.inbox, letterId, { timeoutMs: STOP_POLL_MS });

	if (ack.interrupt) return;
	assert.equal(child.process.exitCode, null, `the child ended before it recorded the stop: ${child.stderr()}`);
	await untilStopRecorded(child, letterId);
}

function secondRequestSaw(child: InterruptChild, text: string) {
	return (child.requests()[1] ?? "").includes(text);
}

void describe("a parent's interrupt stops a pi -p child's running call, not the child (plan section 4)", () => {
	for (const call of ["top-level", "codemode"] as const) {
		void it(`stops a ${call} call and continues the same process with the message`, async (t) => {
			const child = startInterruptChild({ call });
			t.after(() => child.process.kill("SIGKILL"));

			const receipt = await interrupt(t, child);
			assert.equal(receipt.verdict, "accepted", child.stderr());
			assert.equal(readReceiptState(receipt.state).kind, "interrupting", receipt.state);

			const exit = await child.exited;
			const ack = await awaitInterruptAck(child.inbox, receipt.messageId);
			assert.equal(ack.resumed, true, "the child confirmed a new run with the message");
			assert.deepEqual(
				ack.interrupt?.stopped.map((stopped) => stopped.name),
				call === "codemode" ? ["codemode", "stall"] : ["stall"],
			);

			assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null }, child.stderr());
			assert.ok(secondRequestSaw(child, BODY), "the next model request carries the parent's message");
			assert.ok(
				secondRequestSaw(child, "interrupted your run on purpose"),
				"and says the parent interrupted on purpose",
			);
			assert.match(child.stdout(), new RegExp(CONTINUED_REPLY));
			assert.deepEqual(child.settles()[0], { aborted: true, marker: true }, "the run-open marker stays across the gap");
		});
	}

	void it("confirms a delivered interrupt from a child that keeps no state file (observation off)", async (t) => {
		const child = startInterruptChild({ call: "top-level", observation: false });
		t.after(() => child.process.kill("SIGKILL"));

		const receipt = await interrupt(t, child);
		const exit = await child.exited;
		const ack = await awaitInterruptAck(child.inbox, receipt.messageId);

		assert.deepEqual(ack, { resumed: true }, "the receipt channel confirms the new run without a state file");
		assert.equal(exit.code, 0, child.stderr());
		assert.ok(secondRequestSaw(child, BODY));
	});

	void it("reports not stopped yet when the call ignores the abort, and delivers once the call ends", async (t) => {
		const child = startInterruptChild({ call: "top-level", ignoresAbort: true });
		t.after(() => child.process.kill("SIGKILL"));

		const receipt = await interrupt(t, child);
		await untilStopRecorded(child, receipt.messageId);
		const early = await awaitInterruptAck(child.inbox, receipt.messageId, { timeoutMs: 1000 });

		assert.equal(early.resumed, false);
		assert.deepEqual(
			early.interrupt?.stopped.map((stopped) => stopped.name),
			["stall"],
			"the child recorded the call it tried to stop",
		);
		assert.equal(child.requests().length, 1, "no new run while the call still runs");

		child.release();
		const exit = await child.exited;
		const late = await awaitInterruptAck(child.inbox, receipt.messageId);

		assert.equal(late.resumed, true, "the pending interrupt delivered the message when the call ended");
		assert.equal(exit.code, 0, child.stderr());
		assert.ok(secondRequestSaw(child, BODY));
	});
});
