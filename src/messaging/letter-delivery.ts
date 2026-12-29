import type { CustomMessageEntryDraft, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MessageRule } from "../agents/message-rule-syntax.ts";
import { wakeDurableTurn } from "../child-run/durable-turn.ts";
import { recordChildInterrupt } from "../child-state/child-state-recorder.ts";
import { isOneShotMode } from "../session/one-shot-mode.ts";
import { letterSightings, planBackgroundMove, startBackgroundMove } from "./background-letter.ts";
import { type RecoverySlot, trackClaimedLetters } from "./claimed-letter-recovery.ts";
import { drainUnderWindow, windowSpent } from "./delivery-window.ts";
import { type DuplicateSlot, duplicateRefusal } from "./duplicate-letters.ts";
import { claimLetter, listPendingLetters, pendingLetterReader, settleClaimedLetter, writeReceipt } from "./inbox.ts";
import { incomingLetter } from "./incoming-letter.ts";
import { type ReceiverPlace, type SenderLookup, senderLookup } from "./letter-sender-identity.ts";
import type { IncomingMessage, IncomingMessageDetails } from "./message-envelope.ts";
import { awaitedQuestionId, noteShownLetter, openQuestion } from "./questions/open-question.ts";
import { declineQuestion, noteAcceptedQuestion, recoveredLetter } from "./questions/question-intake.ts";
import { noteChildQuestionShown } from "./questions/unanswered-child-questions.ts";
import * as receiptState from "./receipt-state.ts";
import { type DeliveryStateSlot, type ReceiverActivity, trackDeliveryState } from "./receiver-delivery-state.ts";
import { decideDelivery, type DrainPhase, type ReceiverWakeState, receiverTurns } from "./receiver-wake-rule.ts";
import { holdInterrupt, interruptLine, trackRunningCalls } from "./run-interrupt.ts";

export interface LetterDeliverySlot extends DeliveryStateSlot, RecoverySlot, DuplicateSlot {}

type Activity = "cutoff" | ReceiverActivity;

interface DrainPass {
	phase: DrainPhase;
	ctx: ExtensionContext;
	here: ReceiverPlace;
	senders: SenderLookup;
	drafts: CustomMessageEntryDraft[];
}

// WARNING: what happens to each letter of one pass over the inbox; when a pass runs is the receiver's part (message-receiver.ts).
export function trackLetterDelivery(pi: ExtensionAPI, slot: LetterDeliverySlot, messageFrom: MessageRule) {
	const delivery = trackDeliveryState(pi, slot);
	const runningCalls = trackRunningCalls(pi);
	const pendingLetters = pendingLetterReader();
	const sightings = letterSightings();

	const activityIn = (phase: DrainPhase, ctx: ExtensionContext) =>
		(phase === "cutoff" ? "cutoff" : delivery.activity(ctx)) satisfies Activity;

	const wakeState = (phase: DrainPhase, activity: Activity, ctx: ExtensionContext) =>
		({
			phase,
			activity,
			stopped: delivery.stopped(),
			oneShot: isOneShotMode(ctx.mode),
			openQuestionId: openQuestion()?.id,
			awaitingAnswer: awaitedQuestionId() !== undefined,
		}) satisfies ReceiverWakeState;

	const recovery = trackClaimedLetters(slot, {
		pi,
		runs: () => delivery.runs(),
		wakes: ({ details }, ctx) =>
			decideDelivery(
				details,
				details.relation,
				wakeState("live", delivery.activity(ctx), ctx),
				details.deliveredAs ?? details.kind,
			).wakes,
	});

	function show(
		message: IncomingMessage,
		activity: Activity,
		drafts: CustomMessageEntryDraft[],
		wakes: boolean,
		kind: IncomingMessageDetails["kind"],
		quietState: string,
	) {
		if (activity === "cutoff") {
			drafts.push({ type: "custom_message", ...message });

			return receiptState.CUTOFF_STATE;
		}

		if (activity === "running") {
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
			wakeDurableTurn();

			return receiptState.busyState(runningCalls.openTools());
		}

		if (wakes) {
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });

			return receiptState.wakeState(kind);
		}

		pi.sendMessage(message, { triggerTurn: false });

		return quietState;
	}

	function interruptRun(message: IncomingMessage, ctx: ExtensionContext) {
		const at = Date.now();
		const { letterId } = message.details;
		const stopped = runningCalls.stopped(at);
		const held = { ...message, content: `${message.content}\n\n${interruptLine(stopped)}` };

		holdInterrupt({ by: "parent", letterId, at, stopped, message: held });
		recordChildInterrupt(pi, { letterId, at, stopped });
		ctx.abort();

		return { state: receiptState.interruptingState(runningCalls.openTools()), message: held };
	}

	function take(name: string, { phase, ctx, here, senders, drafts }: DrainPass) {
		const activity = activityIn(phase, ctx);

		if (activity === "held") return "stop";
		const claimed = claimLetter(here.inbox, name);

		if (!claimed) return 0;
		const rebuilt = incomingLetter(claimed, ctx, senders, messageFrom);

		if ("refusal" in rebuilt) {
			settleClaimedLetter(here.inbox, claimed, "dropped", rebuilt.refusal);

			return 0;
		}

		const { letter, sender } = rebuilt;

		if (declineQuestion(here.inbox, claimed, letter, sender, receiverTurns(ctx))) return 0;
		const question = openQuestion()?.id;

		const { deliveredAs, wakes, answers } = decideDelivery(letter, sender.relation, wakeState(phase, activity, ctx));

		const message = { ...rebuilt.message, details: { ...rebuilt.message.details, deliveredAs } };
		const duplicate = duplicateRefusal(slot, letter);

		if (duplicate) {
			settleClaimedLetter(here.inbox, claimed, "dropped", duplicate);

			return 0;
		}

		const runActive = activity === "running" && ctx.signal !== undefined && !ctx.signal.aborted;

		const move =
			deliveredAs === "background"
				? planBackgroundMove(
						runActive,
						receiptState.busyState(runningCalls.openTools()),
						letter,
						sightings.registrationsAt(name),
					)
				: undefined;

		if (move && "call" in move) startBackgroundMove(here.inbox, letter, move.call, message.details.from.name);

		const moveState = (plan: NonNullable<typeof move>, delivered: string) =>
			"call" in plan
				? receiptState.movingState(runningCalls.openTools())
				: receiptState.notMovedState(plan.reason, delivered);

		if (move && receiptState.moveDelivery(letter.body) === receiptState.SILENT_DELIVERY) {
			settleClaimedLetter(here.inbox, claimed, "accepted", moveState(move, receiptState.SILENT_DELIVERY));

			return 0;
		}

		noteAcceptedQuestion(claimed, letter);
		const awaited = awaitedQuestionId();

		const interrupted =
			deliveredAs === "interrupt" && runActive && awaited === undefined ? interruptRun(message, ctx) : undefined;

		const quiet = receiptState.quietState(delivery.stopped(), letter, sender.relation, question, answers);
		let state = interrupted?.state ?? show(message, activity, drafts, wakes, letter.kind, quiet);

		if (awaited !== undefined) state = receiptState.waitingState(awaited, sender.relation, letter, answers);

		if (move) state = moveState(move, state);

		noteShownLetter({ ...letter, from: message.details.from }, sender.relation);
		noteChildQuestionShown(letter, sender.relation);
		recovery.track(here.inbox, claimed, interrupted?.message ?? message, wakes || interrupted !== undefined);
		writeReceipt(here.inbox, {
			id: letter.id,
			verdict: "accepted",
			detail: sender.awaited ? receiptState.AWAITED_STATE : state,
		});

		return Buffer.byteLength(message.content, "utf8");
	}

	function drain(phase: DrainPhase, ctx: ExtensionContext, here: ReceiverPlace) {
		const drafts: CustomMessageEntryDraft[] = [];
		const pending = listPendingLetters(here.inbox);

		pendingLetters.keep(here.inbox, pending);
		sightings.see(pending);

		if (pending.length === 0) return drafts;
		const activity = activityIn(phase, ctx);
		const senders = senderLookup(here, ctx.sessionManager);

		const peek = (name: string) => {
			const letter = pendingLetters.peek(here.inbox, name);
			const sender = letter && senders(letter);

			if (!letter || !sender) return undefined;

			return {
				sender: letter.from.inbox,
				priority: decideDelivery(letter, sender.relation, wakeState(phase, activity, ctx)).priority,
			};
		};

		const spent = windowSpent(ctx.sessionManager, recovery.unheld(here.inbox));

		drainUnderWindow(pending, spent, peek, (name) => take(name, { phase, ctx, here, senders, drafts }));

		return drafts;
	}

	function recover(ctx: ExtensionContext, here: ReceiverPlace) {
		const senders = senderLookup(here, ctx.sessionManager);

		recovery.recover(
			ctx,
			here,
			(claimed) =>
				recoveredLetter(incomingLetter(claimed, ctx, senders, messageFrom), here.inbox, claimed, receiverTurns(ctx)),
			(claimed, reason) => settleClaimedLetter(here.inbox, claimed, "dropped", reason),
		);
	}

	return { claimed: recovery, drain, recover };
}
