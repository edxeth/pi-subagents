import type { MemberRelation } from "./message-rules.ts";

/**
 * The open question of this member (ADR 0006, "Questions"; "Budgets": one
 * open question per member). The child's `subagent_message` records a
 * question here when its parent holds it (the live path) or when the run ends
 * with it (ask and end); the child's receiver marks it answered when it shows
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

export function forgetOpenQuestion(): void {
	slot().open = undefined;
}

/** The receiver showed a letter: a reply from the parent to the open question answers it. */
export function noteShownLetter(letter: { replyTo: string | undefined }, relation: MemberRelation): void {
	const open = slot().open;

	if (open && relation === "parent" && letter.replyTo === open.id) slot().open = undefined;
}
