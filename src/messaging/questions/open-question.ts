import type { MessageRecipient } from "../message-sender.ts";
import type { EnvelopeRelation } from "../tree/tree-view.ts";

export interface OpenQuestion {
	id: string;
	body: string;
	askedAt: number;
	queuedAt?: MessageRecipient;
	stopped?: boolean;
	// WARNING: absent means the child may still wait for the answer; a slot written before this field existed reads that way, so the slot stays V2.
	waitEnded?: Extract<AnswerWaitEnd, "escape" | "deadline" | "parent-gone"> | "declined";
}

type Settlement =
	| { as: "answered"; letterId: string }
	| { as: "withdrawn"; reason: string | undefined }
	| { as: "settled" };

export type AnswerWaitEnd = Settlement["as"] | "woken" | "deadline" | "parent-gone" | "escape" | "stopped";

interface OpenQuestionSlot {
	open: OpenQuestion | undefined;
	unreportedAnswer?: string;
	answered?: Map<string, string>;
	withdrawn?: Map<string, string | undefined>;
	ended?: Set<string>;
	waiting?: boolean;
	listeners?: Set<() => void>;
	wakeListeners?: Set<(letter: WakeLetter) => void>;
}

export interface WakeLetter {
	kind: string;
	relation: EnvelopeRelation;
	from: { name: string; agent: string };
}

declare global {
	var piSubagentsOpenQuestionV2: OpenQuestionSlot | undefined;
}

function slot() {
	return (globalThis.piSubagentsOpenQuestionV2 ??= { open: undefined });
}

function settle() {
	const current = slot();
	current.open = undefined;
	current.waiting = false;

	for (const listener of current.listeners ?? []) listener();
}

export function openQuestion() {
	return slot().open;
}

export function recordOpenQuestion(question: OpenQuestion) {
	slot().open = question;
	slot().unreportedAnswer = undefined;
}

export function withdrawOpenQuestion(id: string, reason?: string) {
	if (slot().open?.id !== id) return;
	(slot().withdrawn ??= new Map()).set(id, reason);
	settle();
}

export function settlementOf(id: string) {
	const { answered, withdrawn, ended } = slot();
	const letterId = answered?.get(id);

	if (letterId !== undefined) return { as: "answered", letterId } satisfies Settlement;

	if (withdrawn?.has(id)) return { as: "withdrawn", reason: withdrawn.get(id) } satisfies Settlement;

	return ended?.has(id) ? ({ as: "settled" } satisfies Settlement) : undefined;
}

export function noteQueuedQuestion(id: string, recipient: MessageRecipient, stopped: boolean) {
	const { open } = slot();

	if (open?.id === id) slot().open = { ...open, queuedAt: recipient, stopped };
}

export function noteQuestionTaken(id: string) {
	const { open } = slot();

	if (open?.id !== id) return;
	const taken = { ...open };
	delete taken.queuedAt;
	delete taken.stopped;
	slot().open = taken;
}

export function endAnswerWait(id: string, reason: NonNullable<OpenQuestion["waitEnded"]>) {
	const { open } = slot();

	if (open?.id === id && open.waitEnded === undefined) slot().open = { ...open, waitEnded: reason };
}

export function forgetOpenQuestion() {
	const current = slot();
	current.open = undefined;
	current.waiting = false;
	current.answered = undefined;
	current.unreportedAnswer = undefined;
	current.withdrawn = undefined;
	current.ended = undefined;
}

export function releaseAnswerWaits() {
	for (const listener of slot().listeners ?? []) listener();
}

export function endOpenQuestion() {
	const open = slot().open;

	if (!open) return;
	(slot().ended ??= new Set()).add(open.id);
	settle();
}

// WARNING: the one rule for what a letter does to an open question and the wait for its answer: the receiver decides the delivery with it before the letter is shown, and noteShownLetter applies it after.
export function effectOnQuestion(
	letter: { kind: string; replyTo: string | undefined },
	relation: EnvelopeRelation,
	question: { openQuestionId: string | undefined; awaitingAnswer: boolean },
) {
	const { openQuestionId, awaitingAnswer } = question;
	const answers = openQuestionId !== undefined && relation === "parent" && letter.replyTo === openQuestionId;

	return { answers, endsWait: answers || (awaitingAnswer && letter.kind !== "note") };
}

function effectNow(letter: { kind: string; replyTo: string | undefined }, relation: EnvelopeRelation) {
	const { open, waiting } = slot();

	return effectOnQuestion(letter, relation, { openQuestionId: open?.id, awaitingAnswer: waiting === true });
}

export function wakesAnswerWait(letter: { kind: string; replyTo: string | undefined }, relation: EnvelopeRelation) {
	const { answers, endsWait } = effectNow(letter, relation);

	return endsWait && !answers;
}

export function noteShownLetter(
	letter: { id: string; kind: string; replyTo: string | undefined; from: { name: string; agent: string } },
	relation: EnvelopeRelation,
) {
	const open = slot().open;

	if (!open) return;

	if (effectNow(letter, relation).answers) {
		(slot().answered ??= new Map()).set(open.id, letter.id);
		slot().unreportedAnswer = open.id;
		settle();

		return;
	}

	if (!wakesAnswerWait(letter, relation)) return;
	const wake: WakeLetter = { kind: letter.kind, relation, from: letter.from };

	for (const listener of slot().wakeListeners ?? []) listener(wake);
}

export function onWakeLetter(listener: (letter: WakeLetter) => void) {
	const listeners = (slot().wakeListeners ??= new Set());
	listeners.add(listener);

	return () => listeners.delete(listener);
}

// WARNING: a fast parent's answer is shown, and closes the question, before the model sees it; a wait called in that gap learns it arrived, once.
export function takeUnreportedAnswer() {
	const current = slot();
	const id = current.unreportedAnswer;
	current.unreportedAnswer = undefined;

	return id;
}

export function onQuestionSettled(listener: () => void) {
	const listeners = (slot().listeners ??= new Set());
	listeners.add(listener);

	return () => listeners.delete(listener);
}

export function setWaitingForAnswer(waiting: boolean) {
	slot().waiting = waiting;
}

export function awaitedQuestionId() {
	const current = slot();

	return current.waiting === true ? current.open?.id : undefined;
}
