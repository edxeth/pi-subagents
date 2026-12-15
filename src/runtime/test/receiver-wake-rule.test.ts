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
						yield {
							phase,
							activity,
							stopped,
							oneShot,
							openQuestionId,
							awaitingAnswer,
						} satisfies ReceiverWakeState;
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

function row(deliveredAs: MessageKind, answers: boolean, wakes: boolean, endsWait: boolean, priority: boolean) {
	return { deliveredAs, answers, wakes, endsWait, priority };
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

	void it("follows the documented delivery table row by row, each expected row written from README (Messages, Limits) and ADR 0006 (Delivery by receiver state) (review F19)", () => {
		const open = { ...IDLE, openQuestionId: QUESTION };
		const running = { ...IDLE, activity: "running" } satisfies ReceiverWakeState;
		const waiting = { ...running, openQuestionId: QUESTION, awaitingAnswer: true };
		const other = "m-ffffffff";

		const table: Array<
			[
				string,
				ReceiverWakeState,
				MessageKind,
				EnvelopeRelation,
				string | undefined,
				{
					deliveredAs: MessageKind;
					answers: boolean;
					wakes: boolean;
					endsWait: boolean;
					priority: boolean;
				},
			]
		> = [
			["idle, parent's note", IDLE, "note", "parent", undefined, row("note", false, false, false, false)],
			["idle, sibling's note", IDLE, "note", "sibling", undefined, row("note", false, false, false, false)],
			["idle, descendant's note", IDLE, "note", "descendant", undefined, row("note", false, false, false, false)],
			["idle, child's note", IDLE, "note", "child", undefined, row("note", false, true, false, true)],
			["idle, sibling's request", IDLE, "request", "sibling", undefined, row("request", false, true, false, true)],
			["idle, parent's question", IDLE, "question", "parent", undefined, row("question", false, true, false, true)],
			["idle, child's question", IDLE, "question", "child", undefined, row("question", false, true, false, true)],
			["idle, parent's interrupt", IDLE, "interrupt", "parent", undefined, row("interrupt", false, true, false, true)],
			["idle, parent's answer as a note", open, "note", "parent", QUESTION, row("request", true, true, true, true)],
			[
				"idle and waiting, parent's answer as a note",
				{ ...open, awaitingAnswer: true },
				"note",
				"parent",
				QUESTION,
				row("request", true, true, true, true),
			],
			[
				"idle, parent's answer as a request",
				open,
				"request",
				"parent",
				QUESTION,
				row("request", true, true, true, true),
			],
			[
				"idle, parent's interrupt answer",
				open,
				"interrupt",
				"parent",
				QUESTION,
				row("interrupt", true, true, true, true),
			],
			[
				"idle, sibling's note naming the question",
				open,
				"note",
				"sibling",
				QUESTION,
				row("note", false, false, false, false),
			],
			["idle, parent's note to another letter", open, "note", "parent", other, row("note", false, false, false, false)],
			[
				"stopped, request",
				{ ...IDLE, stopped: true },
				"request",
				"parent",
				undefined,
				row("request", false, false, false, false),
			],
			[
				"stopped, child's note",
				{ ...IDLE, stopped: true },
				"note",
				"child",
				undefined,
				row("note", false, false, false, false),
			],
			[
				"stopped, parent's answer",
				{ ...open, stopped: true },
				"note",
				"parent",
				QUESTION,
				row("request", true, false, true, true),
			],
			["running, request", running, "request", "parent", undefined, row("request", false, false, false, false)],
			[
				"running, child's question",
				running,
				"question",
				"child",
				undefined,
				row("question", false, false, false, true),
			],
			["running, background", running, "background", "parent", undefined, row("background", false, false, false, true)],
			[
				"waiting, sibling's request",
				waiting,
				"request",
				"sibling",
				undefined,
				row("request", false, false, true, true),
			],
			["waiting, child's question", waiting, "question", "child", undefined, row("question", false, false, true, true)],
			["waiting, child's note", waiting, "note", "child", undefined, row("note", false, false, false, false)],
			["waiting, parent's answer", waiting, "note", "parent", QUESTION, row("request", true, false, true, true)],
			[
				"run ending, request",
				{ ...IDLE, activity: "held" },
				"request",
				"parent",
				undefined,
				row("request", false, false, false, false),
			],
			[
				"start drain, request",
				{ ...IDLE, phase: "start" },
				"request",
				"parent",
				undefined,
				row("request", false, false, false, false),
			],
			[
				"cutoff, request",
				{ ...IDLE, phase: "cutoff", activity: "cutoff" },
				"request",
				"parent",
				undefined,
				row("request", false, false, false, false),
			],
			[
				"print mode, request",
				{ ...IDLE, oneShot: true },
				"request",
				"parent",
				undefined,
				row("request", false, false, false, false),
			],
		];

		for (const [what, state, kind, relation, replyTo, expected] of table) {
			assert.deepEqual(decideDelivery({ kind, replyTo }, relation, state), expected, what);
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
