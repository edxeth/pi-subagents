import type {
	AgentBeforeSettleEventResult,
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
	claimLetter,
	ensureInbox,
	inboxPathForSession,
	listPendingLetters,
	pendingLetterReader,
	removeInbox,
	returnClaimedLetter,
	writeReceipt,
} from "../session/inbox.ts";
import { letterIdsInSession } from "../session/inbox-transcript.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { installAttemptIntakeRefusal } from "./attempt-intake-refusal.ts";
import {
	type IncomingMessage,
	type IncomingMessageDetails,
	type RecoverySlot,
	trackClaimedLetters,
} from "./claimed-letter-recovery.ts";
import { drainUnderWindow, isPriorityLetter, windowSpent } from "./delivery-window.ts";
import { type DuplicateSlot, duplicateRefusal } from "./duplicate-letters.ts";
import { dropLetter } from "./letter-drop.ts";
import { incomingLetter } from "./incoming-letter.ts";
import { type SenderLookup, senderLookup } from "./letter-sender-identity.ts";
import { SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import type { MessageRule } from "../agents/message-rule-syntax.ts";
import { launchedParentAgent, readOwnMessageRules } from "./message-rules.ts";
import { type DeliveryState, type DeliveryStateSlot, trackDeliveryState } from "./receiver-delivery-state.ts";
import { launchedTreeDirectory } from "./tree-membership.ts";
import * as receiptState from "./receipt-state.ts";
import {
	answersAwaitedQuestion,
	answersOpenQuestion,
	awaitedQuestionId,
	noteShownLetter,
	wakesAnswerWait,
} from "./open-question.ts";
import { noteChildQuestionShown } from "./unanswered-child-questions.ts";
import { declineQuestion, noteAcceptedQuestion, recoveredLetter } from "./question-intake.ts";
import { type DrainPhase, isOneShot, receiverTurns, wouldWake } from "./receiver-wake-rule.ts";
import { durableTurnEnabled, reportingWork, subscribeReportingWork, wakeDurableTurn } from "./durable-turn.ts";
import { type InboxWatch, watchInboxFolder } from "./inbox-watch.ts";

const INBOX_POLL_INTERVAL_MS = 1000;

interface ReceiverSlot extends DeliveryStateSlot, RecoverySlot, DuplicateSlot {
	active: { close(): void } | undefined;
}

declare global {
	var piSubagentsMessageReceiverV1: ReceiverSlot | undefined;
}

export interface MessageReceiverOptions {
	pollIntervalMs?: number;
	onPass?: () => void;
}

interface LaunchedParent {
	inbox: string;
	agent: string | undefined;
}

export interface ReceiverPlace {
	inbox: string;
	transcript: string | undefined;
	parent: LaunchedParent | undefined;
	tree: string | undefined;
}

export interface InboxReceiverOptions extends MessageReceiverOptions {
	messageFrom: MessageRule;
	place(ctx: ExtensionContext): ReceiverPlace;
	startsAtSessionStart(ctx: ExtensionContext): boolean;
	prepareInbox?: (inbox: string) => void;
}

interface InboxReceiver {
	start: () => void;
	unreadWake: () => IncomingMessageDetails | undefined;
	reopenForWait: () => void;
}

type ClaimState = "cutoff" | "running" | "idle";

export function installInboxReceiver(pi: ExtensionAPI, options: InboxReceiverOptions) {
	const pollIntervalMs = options.pollIntervalMs ?? INBOX_POLL_INTERVAL_MS;

	const slot: ReceiverSlot = (globalThis.piSubagentsMessageReceiverV1 ??= { active: undefined });

	const delivery: DeliveryState = trackDeliveryState(pi, slot);

	const recovery = trackClaimedLetters(slot, {
		pi,
		runs: () => delivery.runs(),
		wakes: (message, current) =>
			wouldWake(
				message.details.kind,
				message.details.relation,
				"live",
				delivery.activity(current),
				current,
				delivery.stopped(),
			),
	});

	const openTools = new Map<string, { name: string; startedAt: number }>();
	const pendingLetters = pendingLetterReader();
	let ctx: ExtensionContext | undefined;
	let place: ReceiverPlace | undefined;
	let watching: InboxWatch | undefined;
	let cutOff = false;
	let cutoffDeferred = false;
	let unsubscribeRunning: (() => void) | undefined;

	function stopWatching() {
		watching?.close();
		watching = undefined;
	}

	const consumer = { close: stopWatching };

	function show(
		message: IncomingMessage,
		state: ClaimState,
		drafts: CustomMessageEntryDraft[],
		wakes: boolean,
		kind: IncomingMessageDetails["kind"],
	) {
		if (state === "cutoff") {
			drafts.push({ type: "custom_message", ...message });

			return receiptState.CUTOFF_STATE;
		}

		if (state === "running") {
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
			wakeDurableTurn();

			return receiptState.busyState(openTools.values());
		}

		if (wakes) {
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });

			return receiptState.wakeState(kind);
		}

		pi.sendMessage(message, { triggerTurn: false });

		return delivery.stopped() ? receiptState.STOPPED_STATE : receiptState.IDLE_STATE;
	}

	function take(
		name: string,
		phase: DrainPhase,
		current: ExtensionContext,
		here: ReceiverPlace,
		drafts: CustomMessageEntryDraft[],
		senders: SenderLookup,
	) {
		const activity = phase === "cutoff" ? "cutoff" : delivery.activity(current);

		if (activity === "held") return "stop";
		const claimed = claimLetter(here.inbox, name);

		if (!claimed) return 0;
		const rebuilt = incomingLetter(claimed, current, senders, options.messageFrom);

		if ("refusal" in rebuilt) {
			dropLetter(here.inbox, claimed, rebuilt.refusal);

			return 0;
		}

		const { message, content, letter, sender } = rebuilt;

		if (phase === "start" && answersAwaitedQuestion(letter, sender.relation)) {
			returnClaimedLetter(here.inbox, claimed);

			return "stop";
		}

		if (declineQuestion(here.inbox, claimed, letter, sender, receiverTurns(current))) return 0;

		const kind = answersAwaitedQuestion(letter, sender.relation) ? "request" : letter.kind;
		const wakes = wouldWake(kind, sender.relation, phase, activity, current, delivery.stopped());
		const duplicate = duplicateRefusal(slot, letter);

		if (duplicate) {
			dropLetter(here.inbox, claimed, duplicate);

			return 0;
		}

		noteAcceptedQuestion(claimed, letter);
		const awaited = awaitedQuestionId();
		const answers = answersOpenQuestion(letter, sender.relation);
		let state = show(message, activity, drafts, wakes, kind);

		if (awaited !== undefined) state = receiptState.waitingState(awaited, sender.relation, letter, answers);
		noteShownLetter({ ...letter, from: message.details.from }, sender.relation);
		noteChildQuestionShown(letter, sender.relation);
		recovery.track(here.inbox, claimed, message, wakes);
		writeReceipt(here.inbox, {
			id: letter.id,
			verdict: "accepted",
			detail: sender.awaited ? receiptState.AWAITED_STATE : state,
		});

		return Buffer.byteLength(content, "utf8");
	}

	function drain(phase: DrainPhase) {
		const drafts: CustomMessageEntryDraft[] = [];
		const current = ctx;
		const here = place;

		if (!current || !here || (cutOff && phase !== "cutoff")) return drafts;

		const pending = listPendingLetters(here.inbox);

		pendingLetters.keep(here.inbox, pending);

		if (pending.length === 0) return drafts;
		const activity = phase === "cutoff" ? "cutoff" : delivery.activity(current);
		const senders = senderLookup(here, current.sessionManager);

		const peek = (name: string) => {
			const letter = pendingLetters.peek(here.inbox, name);
			const sender = letter && senders(letter);

			if (!letter || !sender) return undefined;
			const kind = answersAwaitedQuestion(letter, sender.relation) ? "request" : letter.kind;
			const wakes = wouldWake(kind, sender.relation, phase, activity, current, delivery.stopped());
			const endsWait = answersOpenQuestion(letter, sender.relation) || wakesAnswerWait(letter, sender.relation);

			return {
				sender: letter.from.inbox,
				priority: isPriorityLetter(kind, sender.relation, endsWait, wakes),
			};
		};

		const spent = windowSpent(current.sessionManager, SUBAGENT_MESSAGE_CUSTOM_TYPE, recovery.unheld(here.inbox));

		drainUnderWindow(pending, spent, peek, (name) => take(name, phase, current, here, drafts, senders));

		return drafts;
	}

	const acknowledgeRecorded = (current: ExtensionContext | undefined = ctx) => {
		if (current) recovery.acknowledge(current, place?.transcript);
	};

	const drainLive = () =>
		runInBackground(() => {
			drain("live");

			if (ctx) recovery.releaseHeld(ctx);
			options.onPass?.();
		});

	const backstop = () =>
		runInBackground(() => {
			drain("live");
			acknowledgeRecorded();
			options.onPass?.();
		});

	function runInBackground(operation: () => void) {
		try {
			operation();
		} catch (error) {
			console.error(`pi-subagents: reading the inbox ${place?.inbox ?? ""} failed: ${String(error)}`);
		}
	}

	function start() {
		const here = place;
		const current = ctx;

		if (!current || !here || watching || cutOff) return;
		slot.active?.close();
		slot.active = consumer;
		(options.prepareInbox ?? ensureInbox)(here.inbox);
		const senders = senderLookup(here, current.sessionManager);

		recovery.recover(
			current,
			here,
			(claimed) =>
				recoveredLetter(
					incomingLetter(claimed, current, senders, options.messageFrom),
					here.inbox,
					claimed,
					receiverTurns(current),
				),
			(claimed, reason) => dropLetter(here.inbox, claimed, reason),
		);
		drain("start");
		watching = watchInboxFolder(here.inbox, drainLive, backstop, pollIntervalMs);
	}

	function reopen(here: ReceiverPlace) {
		cutOff = false;
		slot.active?.close();
		slot.active = consumer;
		watching = watchInboxFolder(here.inbox, drainLive, backstop, pollIntervalMs);
		drain("live");
	}

	function reopenAfterCutoff() {
		const here = place;

		if (!cutOff || !ctx || !here || watching || !isOneShot(ctx) || !durableTurnEnabled(ctx.mode)) return;

		if (reportingWork() === 0) return;
		reopen(here);
	}

	function reopenForWait() {
		const here = place;

		if (!cutOff || !ctx || !here || watching || !isOneShot(ctx)) return;
		reopen(here);
	}

	pi.on("session_start", (event, startCtx) => {
		slot.active?.close();

		if (event.reason !== "reload") slot.recentLetters = undefined;

		ctx = startCtx;
		place = options.place(startCtx);
		cutOff = false;
		recovery.keepOnly(place.inbox);
		unsubscribeRunning?.();
		unsubscribeRunning = subscribeReportingWork(() => runInBackground(reopenAfterCutoff));

		if (options.startsAtSessionStart(startCtx)) start();
	});

	pi.on("tool_execution_start", (event: ToolExecutionStartEvent) => {
		if (!event.parentToolCallId) openTools.set(event.toolCallId, { name: event.toolName, startedAt: Date.now() });
	});

	pi.on("tool_execution_end", (event: ToolExecutionEndEvent) => {
		openTools.delete(event.toolCallId);
	});

	pi.on("turn_end", () => acknowledgeRecorded());

	pi.on("agent_settled", (event, settledCtx) => {
		if (!ctx || !place) return;
		acknowledgeRecorded();
		recovery.settled(settledCtx, place, event.aborted);

		if (cutoffDeferred && isOneShot(settledCtx) && !cutOff) {
			cutOff = true;
			stopWatching();
		}
	});

	pi.on("agent_end", () => openTools.clear());

	pi.on("agent_before_settle", (event, settleCtx) => {
		if (!isOneShot(settleCtx) || cutOff || !watching) return undefined;

		if (durableTurnEnabled(settleCtx.mode) && reportingWork() > 0) {
			cutoffDeferred = true;

			return undefined;
		}

		ctx = settleCtx;
		cutOff = true;
		stopWatching();
		const entries = drain("cutoff");

		return (entries.length > 0 ? { entries: [...event.entries, ...entries], continue: true } : undefined) satisfies
			| AgentBeforeSettleEventResult
			| undefined;
	});

	pi.on("session_shutdown", (event, shutdownCtx) => {
		stopWatching();
		unsubscribeRunning?.();
		unsubscribeRunning = undefined;

		if (slot.active === consumer) slot.active = undefined;
		ctx = undefined;
		acknowledgeRecorded(shutdownCtx);

		if (event.reason === "reload" && place) recovery.reloading(shutdownCtx, place);
	});

	function unreadWake() {
		if (!place || !ctx) return undefined;

		return recovery.unreadWake(
			place.inbox,
			letterIdsInSession(ctx.sessionManager.getEntries(), SUBAGENT_MESSAGE_CUSTOM_TYPE),
		);
	}

	return { start, unreadWake, reopenForWait } satisfies InboxReceiver;
}

export function installMessageReceiver(pi: ExtensionAPI, env: NodeJS.ProcessEnv, options: MessageReceiverOptions = {}) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1" || !sessionFile) return undefined;

	if (isVerifierAttemptSession(sessionFile)) {
		installAttemptIntakeRefusal(pi, inboxPathForSession(sessionFile), options);

		return undefined;
	}

	const parentInbox = env.PI_SUBAGENT_PARENT_INBOX || undefined;

	const place: ReceiverPlace = {
		inbox: inboxPathForSession(sessionFile),
		transcript: sessionFile,
		parent: parentInbox ? { inbox: parentInbox, agent: launchedParentAgent(env) } : undefined,
		tree: launchedTreeDirectory(env),
	};

	const receiver = installInboxReceiver(pi, {
		...options,
		messageFrom: readOwnMessageRules(env).messageFrom,
		place: () => place,
		startsAtSessionStart: () => true,
	});

	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "quit" && ctx.sessionManager.getSessionFile() === undefined) removeInbox(place.inbox);
	});

	return receiver;
}

export function resetMessageReceiverForTest() {
	globalThis.piSubagentsMessageReceiverV1?.active?.close();
	globalThis.piSubagentsMessageReceiverV1 = undefined;
}
