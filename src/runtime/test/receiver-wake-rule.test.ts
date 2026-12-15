import { decideDelivery, type DrainPhase, type ReceiverWakeState } from "../receiver-wake-rule.ts";
import type { ReceiverActivity } from "../receiver-delivery-state.ts";
import type { MessageKind } from "../../session/inbox.ts";
import type { EnvelopeRelation } from "../tree-view.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const RELATIONS: EnvelopeRelation[] = ["parent", "child", "descendant", "sibling", "other"];

const KINDS: MessageKind[] = ["note", "request", "question", "interrupt", "background"];

const QUESTION = "m-0a0b0c0d";

const IDLE: ReceiverWakeState = {
	phase: "live",
	activity: "idle",
	stopped: false,
	oneShot: false,
	openQuestionId: undefined,
	awaitingAnswer: false,
};

function* states() {
	const phases: Array<[DrainPhase, "cutoff" | ReceiverActivity]> = [
		["live", "idle"],
		["live", "running"],
		["live", "held"],
		["start", "idle"],
		["cutoff", "cutoff"],
	];

	for (const [phase, activity] of phases) {
		for (const stopped of [false, true]) {
			for (const oneShot of [false, true]) {
				for (const openQuestionId of [undefined, QUESTION]) {
					for (const awaitingAnswer of openQuestionId ? [false, true] : [false]) {
						yield { phase, activity, stopped, oneShot, openQuestionId, awaitingAnswer } satisfies ReceiverWakeState;
					}
				}
			}
		}
	}
}

function* rows() {
	for (const state of states()) {
		for (const kind of KINDS) {
			for (const relation of RELATIONS) {
				for (const replyTo of [undefined, QUESTION, "m-ffffffff"]) yield { state, letter: { kind, replyTo }, relation };
			}
		}
	}
}

void describe("the receiver's one wake decision (ADR 0006, Delivery by receiver state)", () => {
	void it("wakes an idle interactive receiver for a request, a question, and a note from its own child only", () => {
		for (const relation of RELATIONS) {
			assert.equal(decideDelivery({ kind: "request", replyTo: undefined }, relation, IDLE).wakes, true, relation);
			assert.equal(decideDelivery({ kind: "question", replyTo: undefined }, relation, IDLE).wakes, true, relation);
			assert.equal(
				decideDelivery({ kind: "note", replyTo: undefined }, relation, IDLE).wakes,
				relation === "child",
				`note from ${relation}`,
			);
		}
	});

	void it("delivers the parent's note that answers the open question as a request, which wakes an idle child with or without an answer wait (the child without auto-exit that sat idle)", () => {
		for (const awaitingAnswer of [false, true]) {
			const decision = decideDelivery({ kind: "note", replyTo: QUESTION }, "parent", {
				...IDLE,
				openQuestionId: QUESTION,
				awaitingAnswer,
			});

			assert.deepEqual(decision, {
				deliveredAs: "request",
				answers: true,
				wakes: true,
				endsWait: true,
				priority: true,
			});
		}
	});

	void it("keeps interrupt and background answers their own kind, and a note that does not answer stays a note", () => {
		const open = { ...IDLE, openQuestionId: QUESTION };
		assert.equal(decideDelivery({ kind: "interrupt", replyTo: QUESTION }, "parent", open).deliveredAs, "interrupt");
		assert.equal(decideDelivery({ kind: "background", replyTo: QUESTION }, "parent", open).deliveredAs, "background");
		assert.equal(decideDelivery({ kind: "note", replyTo: undefined }, "parent", open).deliveredAs, "note");
		assert.equal(decideDelivery({ kind: "note", replyTo: "m-ffffffff" }, "parent", open).deliveredAs, "note");
		assert.equal(decideDelivery({ kind: "note", replyTo: QUESTION }, "sibling", open).deliveredAs, "note");
	});

	void it("follows the delivery table for every kind, relation, reply and receiver state", () => {
		for (const { state, letter, relation } of rows()) {
			const decision = decideDelivery(letter, relation, state);

			const answers =
				relation === "parent" && state.openQuestionId !== undefined && letter.replyTo === state.openQuestionId;

			const deliveredAs = answers && letter.kind === "note" ? "request" : letter.kind;

			const wakes =
				state.phase === "live" &&
				state.activity === "idle" &&
				!state.stopped &&
				!state.oneShot &&
				(deliveredAs !== "note" || relation === "child");

			const endsWait = answers || (state.awaitingAnswer && letter.kind !== "note");
			const what = JSON.stringify({ state, letter, relation });

			assert.equal(decision.answers, answers, what);
			assert.equal(decision.deliveredAs, deliveredAs, what);
			assert.equal(decision.wakes, wakes, what);
			assert.equal(decision.endsWait, endsWait, what);
			assert.equal(
				decision.priority,
				endsWait ||
					wakes ||
					letter.kind === "interrupt" ||
					letter.kind === "background" ||
					(letter.kind === "question" && relation === "child"),
				what,
			);
		}
	});

	void it("replays a letter as the kind it was first delivered as, whatever the open question is by then (review F9)", () => {
		for (const { state, letter, relation } of rows()) {
			const first = decideDelivery(letter, relation, state);

			for (const later of [state, { ...state, openQuestionId: undefined, awaitingAnswer: false }]) {
				const replay = decideDelivery(letter, relation, later, first.deliveredAs);
				const what = JSON.stringify({ state, later, letter, relation });

				assert.equal(replay.deliveredAs, first.deliveredAs, what);
				assert.equal(replay.wakes, first.wakes, what);
			}
		}
	});
});
