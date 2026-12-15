import type { MessageKind } from "../session/inbox.ts";
import type { MessageRecipient } from "./message-sender.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

export interface OpenQuestion {
	id: string;
	body: string;
	askedAt: number;
	queuedAt?: MessageRecipient;
	stopped?: boolean;
}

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

// WARNING: module state on purpose, unlike the slot: it mirrors auto-exit's operator takeover, which a /reload resets, and subagent-done resets it at install.
let operatorHeld = false;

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

export function wasWithdrawn(id: string) {
	return slot().withdrawn?.has(id) ?? false;
}

export function withdrawalReason(id: string) {
	return slot().withdrawn?.get(id);
}

export function noteQueuedQuestion(id: string, recipient: MessageRecipient, stopped: boolean) {
	const { open } = slot();

	if (open?.id === id) slot().open = { ...open, queuedAt: recipient, stopped };
}

export function noteQuestionTaken(id: string) {
	const { open } = slot();

	if (open?.id === id) slot().open = { id: open.id, body: open.body, askedAt: open.askedAt };
}

export function forgetOpenQuestion() {
	const current = slot();
	current.open = undefined;
	current.waiting = false;
	current.answered = undefined;
	current.unreportedAnswer = undefined;
	current.withdrawn = undefined;
	current.ended = undefined;
	operatorHeld = false;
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

export function answersOpenQuestion(letter: { replyTo: string | undefined }, relation: EnvelopeRelation) {
	const open = slot().open;

	return open !== undefined && relation === "parent" && letter.replyTo === open.id;
}

export function wakesAnswerWait(letter: { kind: string; replyTo: string | undefined }, relation: EnvelopeRelation) {
	return slot().waiting === true && letter.kind !== "note" && !answersOpenQuestion(letter, relation);
}

export function noteShownLetter(
	letter: { id: string; kind: string; replyTo: string | undefined; from: { name: string; agent: string } },
	relation: EnvelopeRelation,
) {
	const open = slot().open;

	if (!open) return;

	if (answersOpenQuestion(letter, relation)) {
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

export function answeredBy(id: string) {
	return slot().answered?.get(id);
}

// WARNING: a fast parent's answer is shown, and closes the question, before the model sees it; a wait called in that gap learns it arrived, once.
export function takeUnreportedAnswer() {
	const current = slot();
	const id = current.unreportedAnswer;
	current.unreportedAnswer = undefined;

	return id;
}

export function endedUnanswered(id: string) {
	return slot().ended?.has(id) ?? false;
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

export function answersAwaitedQuestion(letter: { replyTo: string | undefined }, relation: EnvelopeRelation) {
	const current = slot();

	return current.waiting === true && relation === "parent" && letter.replyTo === current.open?.id;
}

export function setOperatorHeld(held: boolean) {
	operatorHeld = held;
}

// WARNING: a note that answers the open question is delivered as a request, so it starts an idle receiver's turn: a child that ended its turn with the question open and holds no answer wait (an interactive pane without auto-exit) never reads a plain note. An operator takeover keeps such a note quiet.
export function deliveryKind(letter: { kind: MessageKind; replyTo: string | undefined }, relation: EnvelopeRelation) {
	if (answersAwaitedQuestion(letter, relation)) return "request";
	const quiet = operatorHeld || letter.kind !== "note";

	return !quiet && answersOpenQuestion(letter, relation) ? "request" : letter.kind;
}

export function answerWakes(letter: { kind: MessageKind; replyTo: string | undefined }, relation: EnvelopeRelation) {
	return answersOpenQuestion(letter, relation) && deliveryKind(letter, relation) === "request";
}

export function resetOpenQuestionForTest() {
	globalThis.piSubagentsOpenQuestionV2 = undefined;
}
