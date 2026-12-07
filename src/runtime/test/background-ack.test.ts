import { join } from "node:path";
import { backgroundResult } from "../background-ack.ts";
import { UNREADABLE_LETTER } from "../incoming-letter.ts";
import { movingState, notMovedState, wakeState } from "../receipt-state.ts";
import { inboxPathForSession, writeMoveReceipt } from "../../session/inbox.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";

const ID = "m-0000000a";

const SHORT_WAIT = { timeoutMs: 50, pollMs: 10 };

function scout() {
	return { label: "scout", inbox: inboxPathForSession(join(createTestDir(), "scout.jsonl")) };
}

function accepted(state: string) {
	return { verdict: "accepted", text: `Accepted by scout (${state}). Message id: ${ID}.`, state, messageId: ID };
}

const MOVING = movingState([{ name: "bash", startedAt: 0 }], 252_000);

void describe("the sender's result for kind background (plan section 3, review F1/F2)", () => {
	void it("says which call moved, that the call returned and where its exit message goes, never that the child went on", async () => {
		const recipient = scout();

		writeMoveReceipt(recipient.inbox, ID, {
			moved: true,
			callId: "call-1",
			jobId: "j-3f2a",
			command: "npm run build",
			ranMs: 252_000,
			nested: false,
			otherCalls: [],
			stoppable: true,
		});

		assert.equal(
			await backgroundResult(recipient, accepted(MOVING), SHORT_WAIT),
			`Moved scout's bash call to the background: job j-3f2a (npm run build, ran 4m 12s). The call returned. Its exit message goes to scout, not to you. Message id: ${ID}.`,
		);
	});

	void it("names a script and other calls that still keep the child's turn open, and a job no one can stop", async () => {
		const recipient = scout();

		writeMoveReceipt(recipient.inbox, ID, {
			moved: true,
			jobId: "j-3f2a",
			command: "npm   run\nbuild",
			ranMs: 5000,
			nested: true,
			otherCalls: ["read"],
			stoppable: false,
		});

		assert.equal(
			await backgroundResult(recipient, accepted(MOVING), SHORT_WAIT),
			`Moved scout's bash call to the background: job j-3f2a (npm run build, ran 5.0s). The call returned; the script that made it goes on; other calls of its batch still keep its turn open: read. Its exit message goes to scout, not to you. scout has no exec_command, so the job cannot be stopped: it ends by itself, at its own timeout, or with scout. Message id: ${ID}.`,
		);
	});

	void it("reports a move the child's runtime refused, and that the note still arrives as a request", async () => {
		const recipient = scout();

		writeMoveReceipt(recipient.inbox, ID, { moved: false, reason: "that bash call is no longer running" });
		assert.equal(
			await backgroundResult(recipient, accepted(MOVING), SHORT_WAIT),
			`Not moved in scout: that bash call is no longer running. Your note is delivered as a request. Message id: ${ID}.`,
		);
	});

	void it("reports a move without a receipt as not confirmed, never as moved", async () => {
		assert.equal(
			await backgroundResult(scout(), accepted(MOVING), SHORT_WAIT),
			`Move asked of scout: not confirmed. Within 10 s its runtime reported no move. Check it with subagent_status before you act again. Message id: ${ID}.`,
		);
	});

	void it("names the running call and points to interrupt when no bash call runs", async () => {
		const busy = "running stall for 5s";
		const reason = `no bash call of its run is running (${busy})`;

		assert.equal(
			await backgroundResult(scout(), accepted(notMovedState(reason, busy))),
			`Nothing moved in scout: ${reason}. Your note is delivered as a request (${busy}). To stop that call instead, send kind "interrupt". Message id: ${ID}.`,
		);
	});

	void it("says an idle child got the note as a request that starts a turn", async () => {
		assert.equal(
			await backgroundResult(scout(), accepted(notMovedState("it was not running a call", wakeState("request")))),
			`Nothing moved in scout: it was not running a call. Your note is delivered as a request (idle; this request starts a turn). Message id: ${ID}.`,
		);
	});

	void it("says that a letter without text delivered nothing", async () => {
		const state = notMovedState("it was not running a call", "the letter has no text, so nothing was delivered");

		assert.equal(
			await backgroundResult(scout(), accepted(state)),
			`Nothing moved in scout: it was not running a call. Your letter had no text, so nothing was delivered. Message id: ${ID}.`,
		);
	});

	void it("tells the sender that a child which dropped the letter as unreadable may be older", async () => {
		const dropped = {
			verdict: "dropped",
			text: `Dropped by scout: ${UNREADABLE_LETTER}.`,
			reason: UNREADABLE_LETTER,
			messageId: ID,
		};

		assert.equal(
			await backgroundResult(scout(), dropped),
			`Dropped by scout: ${UNREADABLE_LETTER}. The child may run an older pi-subagents that does not know kind background: send kind interrupt or request instead.`,
		);
		assert.equal(
			await backgroundResult(scout(), { ...dropped, reason: "a rule", text: "Dropped by scout: a rule." }),
			"Dropped by scout: a rule.",
		);
	});
});
