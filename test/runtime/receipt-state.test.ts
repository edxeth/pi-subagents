import {
	AWAITED_STATE,
	busyState,
	CUTOFF_STATE,
	IDLE_STATE,
	plainReceiptState,
	STOPPED_STATE,
	waitingState,
	wakeState,
} from "../../src/runtime/receipt-state.ts";
import type { Letter, MessageKind } from "../../src/session/inbox.ts";
import { assert, describe, it } from "../support/index.ts";

const MESSAGE_ID = /\bm-[0-9a-f]{8}\b/;

function letter(kind: MessageKind): Letter {
	return {
		id: "m-00000002",
		kind,
		body: "b",
		replyTo: undefined,
		sentAt: 1,
		from: { inbox: "/s/root.jsonl.inbox", name: "root", agent: "", cwd: "/repo" },
	};
}

/** Every state a receiver writes into an accepted receipt (`message-receiver.ts`: `show` and the question wait). */
function receiverStates(): string[] {
	const now = 1_000_000;

	const states = [
		busyState([{ name: "bash", startedAt: now - 192_000 }], now),
		busyState([], now),
		wakeState("note"),
		wakeState("request"),
		IDLE_STATE,
		CUTOFF_STATE,
		AWAITED_STATE,
		STOPPED_STATE,
	];

	for (const relation of ["parent", "child", "sibling"] as const) {
		for (const kind of ["note", "request", "question"] as const) {
			for (const answers of [true, false]) states.push(waitingState("m-1a2b3c4d", relation, letter(kind), answers));
		}
	}

	return states;
}

void describe("receipt states on the sender's screen", () => {
	void it("puts every state a receiver writes into plain words, without message ids", () => {
		for (const state of receiverStates()) {
			const plain = plainReceiptState(state);

			assert.notEqual(plain, state, `no plain words for: ${state}`);
			assert.doesNotMatch(plain, MESSAGE_ID, plain);
		}
	});

	void it("keeps the open tool and its age of a busy receiver, whatever the tool is called", () => {
		assert.match(plainReceiptState(busyState([{ name: "bash", startedAt: 0 }], 192_000)), /\bbash\b.*3m 12s/);
		// Pi does not restrict tool names: one may hold spaces, or end like an age.
		assert.match(plainReceiptState(busyState([{ name: "build docs", startedAt: 0 }], 12_000)), /build docs call \(12s/);
		assert.match(plainReceiptState(busyState([{ name: "x for 3s", startedAt: 0 }], 12_000)), /x for 3s call \(12s/);
		assert.match(plainReceiptState(busyState([{ name: "", startedAt: 0 }], 12_000)), /current tool call \(12s/);
	});

	void it("shows a state it does not know as the receiver wrote it", () => {
		assert.equal(plainReceiptState("compacting for 4s"), "compacting for 4s");
	});
});
