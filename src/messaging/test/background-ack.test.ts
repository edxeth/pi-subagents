import { join } from "node:path";
import { backgroundResult } from "../background-ack.ts";
import { UNREADABLE_LETTER } from "../incoming-letter.ts";
import type { SendReceipt } from "../message-sender.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import {
	movedState,
	movingState,
	NOTE_DELIVERED,
	notMovedState,
	SILENT_DELIVERY,
	unconfirmedState,
	wakeState,
} from "../receipt-state.ts";
import { inboxPathForSession, writeMoveReceipt } from "../inbox.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";

const ID = "m-0000000a";

const SHORT_WAIT = { timeoutMs: 50 };

function scout() {
	return { label: "scout", inbox: inboxPathForSession(join(createTestDir(), "scout.jsonl")) };
}

function accepted(state: string) {
	return {
		verdict: "accepted",
		text: `Accepted by scout (${state}). Message id: ${ID}.`,
		state,
		messageId: ID,
	} satisfies SendReceipt;
}

const MOVING = movingState([{ name: "bash", startedAt: 0 }], 252_000);

const NOTE = "Go on with the tests.";

// oxlint-disable-next-line no-control-regex -- control and direction characters are what the boundary must remove
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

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
			(await backgroundResult(recipient, accepted(MOVING), NOTE, SHORT_WAIT)).text,
			`Moved scout's bash call to the background: job j-3f2a (npm run build, ran 4m 12s). The call returned. Its exit message goes to scout, not to you. Message id: ${ID}.`,
		);
	});

	void it("names a script and other calls that still keep the child's turn open, never that the script goes on, and a job no one can stop (review F5)", async () => {
		const recipient = scout();

		writeMoveReceipt(recipient.inbox, ID, {
			moved: true,
			callId: "call-1",
			jobId: "j-3f2a",
			command: "npm   run\nbuild",
			ranMs: 5000,
			nested: true,
			otherCalls: ["read"],
			stoppable: false,
		});

		assert.equal(
			(await backgroundResult(recipient, accepted(MOVING), NOTE, SHORT_WAIT)).text,
			`Moved scout's bash call to the background: job j-3f2a (npm run build, ran 5.0s). The call returned; inside the script that made it, the call failed with an error; the script goes on only where it catches that error; other calls of its batch still keep its turn open: read. Its exit message goes to scout, not to you. scout has no exec_command, so the job cannot be stopped: it ends by itself, at its own timeout, or with scout. Message id: ${ID}.`,
		);
	});

	void it("reports a move the child's runtime refused, and that the note still arrives as a request", async () => {
		const recipient = scout();

		writeMoveReceipt(recipient.inbox, ID, { moved: false, reason: "that bash call is no longer running" });
		assert.equal(
			(await backgroundResult(recipient, accepted(MOVING), NOTE, SHORT_WAIT)).text,
			`Not moved in scout: that bash call is no longer running. Your note is delivered as a request. Message id: ${ID}.`,
		);
	});

	void it("reports a move without a receipt as not confirmed, never as moved, with what was delivered", async () => {
		assert.equal(
			(await backgroundResult(scout(), accepted(MOVING), NOTE, SHORT_WAIT)).text,
			`Move asked of scout: not confirmed. Within 10 s its runtime reported no move. Your note is delivered as a request. Check it with subagent_status before you act again. Message id: ${ID}.`,
		);
	});

	void it("names the running call and points to interrupt when no bash call runs", async () => {
		const busy = "running stall for 5s";
		const reason = `no bash call of its run is running (${busy})`;

		assert.equal(
			(await backgroundResult(scout(), accepted(notMovedState(reason, busy)), NOTE)).text,
			`Nothing moved in scout: ${reason}. Your note is delivered as a request (${busy}). To stop that call instead, send kind "interrupt". Message id: ${ID}.`,
		);
	});

	void it("says an idle child got the note as a request that starts a turn", async () => {
		assert.equal(
			(
				await backgroundResult(
					scout(),
					accepted(notMovedState("it was not running a call", wakeState("request"))),
					NOTE,
				)
			).text,
			`Nothing moved in scout: it was not running a call. Your note is delivered as a request (idle; this request starts a turn). Message id: ${ID}.`,
		);
	});

	void it("says that a letter without text delivered nothing", async () => {
		const state = notMovedState("it was not running a call", "the letter has no text, so nothing was delivered");

		assert.equal(
			(await backgroundResult(scout(), accepted(state), NOTE)).text,
			`Nothing moved in scout: it was not running a call. Your letter had no text, so nothing was delivered. Message id: ${ID}.`,
		);
	});

	void it("tells the sender that a child which dropped the letter as unreadable may be older", async () => {
		const dropped = {
			verdict: "dropped",
			text: `Dropped by scout: ${UNREADABLE_LETTER}.`,
			reason: UNREADABLE_LETTER,
			messageId: ID,
		} satisfies SendReceipt;

		assert.equal(
			(await backgroundResult(scout(), dropped, NOTE)).text,
			`Dropped by scout: ${UNREADABLE_LETTER}. The child may run an older pi-subagents that does not know kind background: send kind interrupt or request instead.`,
		);
		assert.equal(
			(await backgroundResult(scout(), { ...dropped, reason: "a rule", text: "Dropped by scout: a rule." }, NOTE)).text,
			"Dropped by scout: a rule.",
		);
	});

	void it("replaces the provisional moving state with the verdict the move receipt gave, and with not confirmed when none came (review F5)", async () => {
		const recipient = scout();

		writeMoveReceipt(recipient.inbox, ID, {
			moved: true,
			callId: "call-1",
			jobId: "j-3f2a",
			command: "make",
			ranMs: 1,
			nested: false,
			otherCalls: [],
			stoppable: true,
		});
		assert.equal(
			(await backgroundResult(recipient, accepted(MOVING), NOTE, SHORT_WAIT)).state,
			movedState("j-3f2a", NOTE_DELIVERED),
		);
		assert.equal(
			(await backgroundResult(recipient, accepted(MOVING), "", SHORT_WAIT)).state,
			unconfirmedState(SILENT_DELIVERY),
		);
	});

	void it("never says a letter without text was delivered as a request when the move was refused late (review F5)", async () => {
		const recipient = scout();

		writeMoveReceipt(recipient.inbox, ID, { moved: false, reason: "the move code could not be loaded: boom" });
		const result = await backgroundResult(recipient, accepted(MOVING), " ", SHORT_WAIT);

		assert.equal(
			result.text,
			`Not moved in scout: the move code could not be loaded: boom. Your letter had no text, so nothing was delivered. Message id: ${ID}.`,
		);
		assert.equal(result.state, notMovedState("the move code could not be loaded: boom", SILENT_DELIVERY));
	});

	void it("reads a move receipt that cannot be read as not confirmed, never as a failure of the send (review F5)", async () => {
		const recipient = scout();
		const receipts = join(recipient.inbox, "receipts");

		mkdirSync(receipts, { recursive: true });
		writeFileSync(join(receipts, `${ID}.moved.json`), "[1]\n");
		const result = await backgroundResult(recipient, accepted(MOVING), NOTE, SHORT_WAIT);

		assert.match(
			result.text,
			/^Move asked of scout: not confirmed\. Its move receipt could not be read: Unreadable move receipt: /,
		);
		assert.equal(result.state, unconfirmedState(NOTE_DELIVERED));
	});

	void it("reports a receipt without a verdict, or a moved one without its facts, as not confirmed, never as Not moved or with an invented job id (review F5)", async () => {
		for (const partial of [{}, { moved: true }, { moved: true, jobId: "j-3f2a" }, { moved: false }]) {
			const recipient = scout();

			const receipts = join(recipient.inbox, "receipts");

			mkdirSync(receipts, { recursive: true });
			writeFileSync(join(receipts, `${ID}.moved.json`), JSON.stringify(partial));
			// oxlint-disable-next-line no-await-in-loop -- Each case is one receipt.
			const result = await backgroundResult(recipient, accepted(MOVING), NOTE, SHORT_WAIT);

			assert.match(
				result.text,
				/^Move asked of scout: not confirmed\. Its move receipt could not be read: /,
				JSON.stringify(partial),
			);
			assert.doesNotMatch(result.text, /job \?|Not moved/);
			assert.equal(result.state, unconfirmedState(NOTE_DELIVERED));
		}
	});

	void it("does not claim a 10 s wait when an abort ended the wait early (review F5)", async () => {
		const stopped = new AbortController();

		stopped.abort();
		const result = await backgroundResult(scout(), accepted(MOVING), NOTE, { ...SHORT_WAIT, signal: stopped.signal });

		assert.match(
			result.text,
			/^Move asked of scout: not confirmed\. The wait was stopped before its runtime reported a move\./,
		);
		assert.doesNotMatch(result.text, /10 s/);
	});

	void it("escapes terminal sequences and direction overrides in the child's command, job id, call names and reason (review F4)", async () => {
		const recipient = scout();
		const hostile = "\u001b]0;owned\u0007\u001b[31mred\u202eevil\u2066";

		writeMoveReceipt(recipient.inbox, ID, {
			moved: true,
			callId: "call-1",
			jobId: `j-1${hostile}`,
			command: `make ${hostile}`,
			ranMs: 1,
			nested: false,
			otherCalls: [hostile],
			stoppable: true,
		});
		const moved = await backgroundResult(recipient, accepted(MOVING), NOTE, SHORT_WAIT);

		writeMoveReceipt(recipient.inbox, ID, { moved: false, reason: hostile });
		const refused = await backgroundResult(recipient, accepted(MOVING), NOTE, SHORT_WAIT);
		const early = await backgroundResult(recipient, accepted(notMovedState(hostile, hostile)), NOTE, SHORT_WAIT);

		const states = [moved.state ?? "", refused.state ?? ""].flatMap((state) => state.split("\n"));

		for (const shown of [moved.text, refused.text, early.text, ...states]) {
			assert.doesNotMatch(shown, CONTROL, shown);
		}
	});
});
