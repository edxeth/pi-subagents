import { join } from "node:path";
import { declineQuestion, type ReceiverTurns } from "../../src/runtime/question-intake.ts";
import type { EnvelopeRelation } from "../../src/runtime/tree-view.ts";
import {
	claimLetter,
	ensureInbox,
	listClaimedLetters,
	listPendingLetters,
	takeReceipt,
	writeLetter,
} from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";
import { letter } from "../support/message-receiver-harness.ts";

/**
 * The receiver's half of a child's question path (ADR 0006, "Questions",
 * check 4; ticket 15): a parent declines a child's question it cannot answer
 * while the child runs, and the child then takes the ask-and-end path. It
 * cannot when it waits for that child's result (a sync launch or resume, or
 * a mixed batch), or when it runs in print mode and its turn does not stay
 * open for that child: print mode without the durable turn, or a child that
 * is not running in this process (the durable turn holds only for the
 * children it runs).
 */

const PRINT_MODE = "your parent runs in print mode and reads nothing until you finish";

const AWAITED = "your parent waits for your result and reads nothing until you finish";

interface Case {
	label: string;
	kind?: "note" | "request" | "question";
	relation?: EnvelopeRelation;
	awaited?: boolean;
	running?: boolean;
	turns: ReceiverTurns;
	/** The decline reason, or undefined when the question goes on to the usual intake. */
	declined: string | undefined;
}

const CASES: Case[] = [
	{ label: "interactive parent, running child", turns: "interactive", running: true, declined: undefined },
	{ label: "interactive parent, child it does not run", turns: "interactive", running: false, declined: undefined },
	{
		label: "interactive parent in a sync wait for the child",
		turns: "interactive",
		awaited: true,
		running: true,
		declined: AWAITED,
	},
	{ label: "durable print-mode parent, running child", turns: "durable-turn", running: true, declined: undefined },
	{
		label: "durable print-mode parent in a sync wait for the child",
		turns: "durable-turn",
		awaited: true,
		running: true,
		declined: AWAITED,
	},
	{
		label: "durable print-mode parent, child it does not run",
		turns: "durable-turn",
		running: false,
		declined: PRINT_MODE,
	},
	{ label: "print mode without the durable turn", turns: "one-shot", running: true, declined: PRINT_MODE },
	{ label: "a request, never declined", kind: "request", turns: "one-shot", awaited: true, declined: undefined },
	{
		label: "a question from the parent side, never declined here",
		relation: "parent",
		turns: "one-shot",
		declined: undefined,
	},
];

void describe("question intake: which parent declines a child's question (ticket 15)", () => {
	for (const entry of CASES) {
		void it(`${entry.label}: ${entry.declined ? "declines" : "passes it on"}`, () => {
			const inbox = join(createTestDir(), "parent.jsonl.inbox");
			ensureInbox(inbox);
			const question = letter({ kind: entry.kind ?? "question", body: "Which schema: v1 or v2?" });
			writeLetter(inbox, question);
			const [name] = listPendingLetters(inbox);
			const claimed = claimLetter(inbox, name);
			assert.ok(claimed);

			const declined = declineQuestion(
				inbox,
				claimed,
				question,
				{ relation: entry.relation ?? "child", awaited: entry.awaited ?? false, running: entry.running ?? false },
				entry.turns,
			);

			if (entry.declined === undefined) {
				assert.equal(declined, false);
				assert.equal(listClaimedLetters(inbox).length, 1, "the claim stays for the usual intake");
				assert.equal(takeReceipt(inbox, question.id), undefined);

				return;
			}

			assert.equal(declined, true);
			assert.deepEqual(listClaimedLetters(inbox), [], "a declined question is deleted unshown");
			assert.deepEqual(takeReceipt(inbox, question.id), {
				id: question.id,
				verdict: "declined",
				detail: entry.declined,
			});
		});
	}
});
