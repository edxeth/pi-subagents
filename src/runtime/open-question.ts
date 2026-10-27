import type { EnvelopeRelation } from "./tree-view.ts";

/**
 * The open question of this member (ADR 0006, "Questions"; "Budgets": one
 * open question per member). The child's `subagent_message` reserves a
 * question here before it sends anything, so a second question in the same
 * parallel batch is refused and a reply shown while the call still waits for
 * its receipt answers it; the call withdraws the reservation when the
 * question is not sent. The child's receiver marks it answered when it shows
 * a letter from the parent whose `reply_to` names it; the open-question check
 * at a normal end of the run reads it (`src/tools/question-outcome.ts`).
 *
 * It lives in a versioned `globalThis` slot, so a `/reload` of the child
 * keeps it; a new process (a resume) starts with none, because the answer
 * comes in the resume task.
 *
 * Typebox-free: it runs in the child extension graph.
 */

export interface OpenQuestion {
	/** The id of the question's letter: the `reply_to` of its answer. */
	id: string;
	body: string;
}

interface OpenQuestionSlot {
	open: OpenQuestion | undefined;
}

declare global {
	/** Versioned like `piSubagentsMessageReceiverV1`: the runtimes before and after a reload share it. */
	var piSubagentsOpenQuestionV1: OpenQuestionSlot | undefined;
}

function slot(): OpenQuestionSlot {
	return (globalThis.piSubagentsOpenQuestionV1 ??= { open: undefined });
}

export function openQuestion(): OpenQuestion | undefined {
	return slot().open;
}

export function recordOpenQuestion(question: OpenQuestion): void {
	slot().open = question;
}

/** The question `id` was not sent: clear it, unless a reply already answered it or another question replaced it. */
export function withdrawOpenQuestion(id: string): void {
	if (slot().open?.id === id) slot().open = undefined;
}

export function forgetOpenQuestion(): void {
	slot().open = undefined;
}

/** The receiver showed a letter: a reply from the parent to the open question answers it. */
export function noteShownLetter(letter: { replyTo: string | undefined }, relation: EnvelopeRelation): void {
	const open = slot().open;

	if (open && relation === "parent" && letter.replyTo === open.id) slot().open = undefined;
}
