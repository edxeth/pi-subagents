import { join } from "node:path";
import { parseMessageRule } from "../../src/agents/message-rule-syntax.ts";
import { isPriorityLetter } from "../../src/runtime/delivery-window.ts";
import { inFlightRefusal } from "../../src/runtime/in-flight-letters.ts";
import { intakeRefusal } from "../../src/runtime/letter-intake-rules.ts";
import type { KnownSender } from "../../src/runtime/letter-sender-identity.ts";
import { outgoingMessageRefusal, publishLetter } from "../../src/runtime/message-sender.ts";
import { childFacts, parentFactsFromAgent } from "../../src/runtime/message-rules.ts";
import {
	isMovingState,
	movedState,
	moveVerdict,
	movingState,
	NOTE_DELIVERED,
	notMovedParts,
	notMovedState,
	plainReceiptState,
	SILENT_DELIVERY,
	unconfirmedState,
	wakeState,
	waitingState,
} from "../../src/runtime/receipt-state.ts";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	type Letter,
	listPendingLetters,
	readClaimedLetter,
	writeLetter,
} from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

const FROM = { inbox: "/s/root.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

function backgroundLetter() {
	const letter: Letter = {
		id: createLetterId(),
		kind: "background",
		body: "Go on.",
		replyTo: undefined,
		sentAt: 1,
		from: FROM,
	};

	return letter;
}

function sender(relation: KnownSender["relation"]) {
	const facts =
		relation === "parent"
			? parentFactsFromAgent("")
			: relation === "child"
				? childFacts("worker")
				: { self: false, root: false, agent: "worker", relations: ["siblings" as const] };

	const known: KnownSender = { relation, facts, shownAs: FROM, awaited: false, running: false };

	return known;
}

void describe("who may send kind background (plan section 3: the rules of interrupt)", () => {
	void it("lets the sender's tool send it only to its own child", () => {
		const message = { kind: "background" as const, body: "Go on.", replyTo: undefined };

		assert.equal(outgoingMessageRefusal(message, "child"), undefined);

		for (const relation of ["parent", "other"] as const) {
			assert.equal(
				outgoingMessageRefusal(message, relation),
				'Refused: a background move goes only from a parent to its own child. Use kind "request" instead.',
			);
		}
	});

	void it("lets a parent's background letter past four unread letters, as an interrupt", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));

		for (let index = 0; index < 4; index += 1) {
			writeLetter(inbox, { ...backgroundLetter(), kind: "note", sentAt: index, from: FROM });
		}

		const recipient = { label: "scout", inbox };

		assert.equal(
			inFlightRefusal(recipient, "child", { kind: "background", replyTo: undefined }, FROM.inbox),
			undefined,
		);
		assert.match(
			inFlightRefusal(recipient, "other", { kind: "background", replyTo: undefined }, FROM.inbox) ?? "",
			/^Refused: /,
		);
	});

	void it("writes the origin and the target a sender's runtime gives (the overlay's route), for the receiver to read back", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const id = createLetterId();
		const target = { callId: "toolu_01", invocation: "0123456789abcdef0123456789abcdef" };

		publishLetter(
			{ label: "scout", inbox },
			FROM,
			{ kind: "background", body: "", replyTo: undefined, origin: "operator", target },
			id,
		);
		const claimed = claimLetter(inbox, listPendingLetters(inbox)[0] ?? "");

		assert.ok(claimed);
		const read = readClaimedLetter(claimed);

		assert.equal(read?.origin, "operator");
		assert.deepEqual(read?.target, target);
	});

	void it("drops at the receiver a background letter from anyone but its parent, also with the operator's origin", () => {
		const rule = parseMessageRule("all");
		const fromOperator = { ...backgroundLetter(), origin: "operator" as const };

		assert.equal(intakeRefusal(fromOperator, sender("parent"), "envelope", rule), undefined);

		for (const relation of ["child", "sibling"] as const) {
			assert.equal(
				intakeRefusal(fromOperator, sender(relation), "envelope", rule),
				"a background move goes only from a parent to its own child",
			);
		}
	});

	void it("is a priority letter, as an interrupt: the delivery window never holds it", () => {
		assert.equal(isPriorityLetter("background", "parent", false, false), true);
		assert.equal(isPriorityLetter("note", "parent", false, false), false);
	});
});

void describe("the receipt states of a background letter (plan section 3)", () => {
	void it("tells a move apart from every other state, and never reads the provisional one as moved and read (review F5)", () => {
		const moving = movingState([{ name: "bash", startedAt: 0 }], 4000);

		assert.equal(moving, "moving its bash call to the background (running bash for 4s)");
		assert.equal(isMovingState(moving), true);
		assert.equal(isMovingState(wakeState("request")), false);
		assert.equal(plainReceiptState(moving), "asked to move its bash call; the move is not confirmed");
	});

	void it("tells the sender's final verdicts apart from the provisional state, each with what was delivered (review F5)", () => {
		assert.deepEqual(moveVerdict(movedState("j-3f2a", NOTE_DELIVERED)), {
			verdict: "moved",
			jobId: "j-3f2a",
			delivery: NOTE_DELIVERED,
		});
		assert.deepEqual(moveVerdict(unconfirmedState(SILENT_DELIVERY)), {
			verdict: "unconfirmed",
			delivery: SILENT_DELIVERY,
		});
		assert.equal(moveVerdict(wakeState("request")), undefined);
		assert.equal(
			plainReceiptState(movedState("j-3f2a", SILENT_DELIVERY)),
			"moved its bash call to the background as job j-3f2a; nothing delivered: the letter had no text",
		);
		assert.equal(
			plainReceiptState(unconfirmedState(NOTE_DELIVERED)),
			"the move is not confirmed; the note is delivered as a request",
		);
	});

	void it("keeps the reason and the delivery state apart, whatever either one holds, and says both (review F5)", () => {
		const reasons = ["it was not running a call", "2 bash calls run: make; make test (3s), sleep 9; echo x (1s)"];

		const deliveries = [
			wakeState("request"),
			waitingState("m-0000000a", "parent", backgroundLetter(), false),
			"running bash for 4s",
			"the letter has no text, so nothing was delivered",
		];

		for (const reason of reasons) {
			for (const delivery of deliveries) {
				const state = notMovedState(reason, delivery);

				assert.deepEqual(notMovedParts(state), { reason, delivery }, state);

				const delivered =
					delivery === SILENT_DELIVERY
						? "nothing delivered: the letter had no text"
						: `the note is delivered as a request: ${plainReceiptState(delivery)}`;

				assert.equal(plainReceiptState(state), `nothing moved: ${reason}; ${delivered}`);
				assert.equal(isMovingState(state), false);
			}
		}
	});
});
