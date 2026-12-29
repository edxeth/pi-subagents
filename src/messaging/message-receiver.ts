import {
	childSessionFile,
	launchedParent,
	launchedTreeDirectory,
	messagingOff,
} from "../launch-contract/child-launch-env.ts";
import type {
	AgentBeforeSettleEventResult,
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { inboxPathForSession, removeInbox, writeInterruptAck } from "./inbox.ts";
import { letterIdOf, letterIdsInSession } from "./inbox-transcript.ts";
import { isOneShotMode } from "../session/one-shot-mode.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { installAttemptIntakeRefusal } from "./attempt-intake-refusal.ts";
import { endDuplicateWindow } from "./duplicate-letters.ts";
import { type LetterDeliverySlot, trackLetterDelivery } from "./letter-delivery.ts";
import type { ReceiverPlace } from "./letter-sender-identity.ts";
import { type IncomingMessageDetails, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import type { MessageRule } from "../agents/message-rule-syntax.ts";
import { readOwnMessageRules } from "./message-rules.ts";
import { ensurePrivateFolder } from "./private-files.ts";
import type { DrainPhase } from "./receiver-wake-rule.ts";
import { durableTurnEnabled, reportingWork, subscribeReportingWork } from "../child-run/durable-turn.ts";
import { type LetterInterrupt, settledByInterrupt } from "./run-interrupt.ts";
import { recordChildInterrupt } from "../child-state/child-state-recorder.ts";
import { INBOX_POLL_INTERVAL_MS, type InboxWatch, watchInboxFolder } from "./inbox-watch.ts";

interface ReceiverSlot extends LetterDeliverySlot {
	active: { close(): void } | undefined;
}

declare global {
	var piSubagentsMessageReceiverV1: ReceiverSlot | undefined;
}

export interface MessageReceiverOptions {
	pollIntervalMs?: number;
	onPass?: () => void;
}

export interface InboxReceiverOptions extends MessageReceiverOptions {
	messageFrom: MessageRule;
	place(ctx: ExtensionContext): ReceiverPlace;
	startsAtSessionStart?: (ctx: ExtensionContext) => boolean;
	prepareInbox?: (inbox: string) => void;
}

interface InboxReceiver {
	start: () => void;
	unreadWake: () => IncomingMessageDetails | undefined;
	reopenForWait: () => void;
}

export function installInboxReceiver(pi: ExtensionAPI, options: InboxReceiverOptions) {
	const pollIntervalMs = options.pollIntervalMs ?? INBOX_POLL_INTERVAL_MS;

	const slot: ReceiverSlot = (globalThis.piSubagentsMessageReceiverV1 ??= { active: undefined });

	const letters = trackLetterDelivery(pi, slot, options.messageFrom);
	let resuming: LetterInterrupt | undefined;
	let ctx: ExtensionContext | undefined;
	let place: ReceiverPlace | undefined;
	let watching: InboxWatch | undefined;
	let cutOff = false;
	let cutoffDeferred = false;
	let unsubscribeRunning: (() => void) | undefined;
	let reloadPass: ReturnType<typeof setImmediate> | undefined;

	function stopWatching() {
		watching?.close();
		watching = undefined;
	}

	const consumer = { close: stopWatching };

	function drain(phase: DrainPhase) {
		if (!ctx || !place || (cutOff && phase !== "cutoff")) return [] satisfies CustomMessageEntryDraft[];

		return letters.drain(phase, ctx, place);
	}

	const acknowledgeRecorded = (current: ExtensionContext | undefined = ctx) => {
		if (current) letters.claimed.acknowledge(current, place?.transcript);
	};

	const drainLive = () =>
		runInBackground(() => {
			drain("live");

			if (ctx) letters.claimed.releaseHeld(ctx);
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
		begin(false);
	}

	// WARNING: after a /reload no prompt follows, so a letter the start drain would show quietly never starts a turn: an interactive receiver takes nothing there and leaves every letter to one live pass. That pass runs on the next loop turn (setImmediate), not after the session start: a later extension's async session_start handler can still run when it starts a turn (accepted, review F18).
	function begin(afterReload: boolean) {
		const here = place;
		const current = ctx;

		if (!current || !here || watching || cutOff) return;
		slot.active?.close();
		slot.active = consumer;
		(options.prepareInbox ?? ensurePrivateFolder)(here.inbox);
		letters.recover(current, here);

		if (afterReload && !isOneShotMode(current.mode)) {
			if (reloadPass) clearImmediate(reloadPass);
			reloadPass = setImmediate(drainLive).unref();
		} else drain("start");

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

		if (!cutOff || !ctx || !here || watching || !isOneShotMode(ctx.mode) || !durableTurnEnabled(ctx.mode)) return;

		if (reportingWork() === 0) return;
		reopen(here);
	}

	function reopenForWait() {
		const here = place;

		if (!cutOff || !ctx || !here || watching || !isOneShotMode(ctx.mode)) return;
		reopen(here);
	}

	pi.on("session_start", (event, startCtx) => {
		slot.active?.close();

		if (event.reason !== "reload") slot.recentLetters = undefined;

		ctx = startCtx;
		place = options.place(startCtx);
		cutOff = false;
		letters.claimed.keepOnly(place.inbox);
		unsubscribeRunning?.();
		unsubscribeRunning = subscribeReportingWork(() => runInBackground(reopenAfterCutoff));

		if (options.startsAtSessionStart?.(startCtx) ?? true) begin(event.reason === "reload");
	});

	pi.on("turn_end", () => acknowledgeRecorded());

	pi.on("message_end", (event) => {
		const message = event.message;

		if (!(message instanceof Object) || message.role !== "custom") return;

		if (message.customType !== SUBAGENT_MESSAGE_CUSTOM_TYPE || !(message.details instanceof Object)) return;
		const { details } = message;
		const letterId = letterIdOf(message);

		if (letterId === undefined) return;
		const deliveredAt = Date.now();

		if ("kind" in details && details.kind === "interrupt") endDuplicateWindow(slot, letterId, deliveredAt);

		if (resuming?.letterId !== letterId) return;
		const { at, stopped } = resuming;
		resuming = undefined;
		recordChildInterrupt(pi, { letterId, at, stopped, resumedAt: deliveredAt });

		try {
			if (place) writeInterruptAck(place.inbox, letterId, deliveredAt);
		} catch (error) {
			console.error(`pi-subagents: writing the interrupt acknowledgement of ${letterId} failed: ${String(error)}`);
		}
	});

	pi.on("agent_settled", (event, settledCtx) => {
		const interrupt = settledByInterrupt(event);

		// WARNING: send inside this handler. Steered right after the abort, or sent after the settle, the message is lost and a print-mode child exits.
		if (interrupt?.by === "parent") {
			resuming = interrupt;
			pi.sendMessage(interrupt.message, { triggerTurn: true });
		}

		if (!ctx || !place) return;
		acknowledgeRecorded();
		letters.claimed.settled(settledCtx, place, event.aborted && !interrupt);

		if (cutoffDeferred && isOneShotMode(settledCtx.mode) && !cutOff) {
			cutOff = true;
			stopWatching();
		}
	});

	pi.on("agent_before_settle", (event, settleCtx) => {
		if (!isOneShotMode(settleCtx.mode) || cutOff || !watching) return undefined;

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

		if (reloadPass) clearImmediate(reloadPass);
		reloadPass = undefined;
		unsubscribeRunning?.();
		unsubscribeRunning = undefined;

		if (slot.active === consumer) slot.active = undefined;
		ctx = undefined;
		acknowledgeRecorded(shutdownCtx);

		if (event.reason === "reload" && place) letters.claimed.reloading(shutdownCtx, place);
	});

	function unreadWake() {
		if (!place || !ctx) return undefined;

		return letters.claimed.unreadWake(place.inbox, letterIdsInSession(ctx.sessionManager.getEntries()));
	}

	return { start, unreadWake, reopenForWait } satisfies InboxReceiver;
}

export function installMessageReceiver(pi: ExtensionAPI, env: NodeJS.ProcessEnv, options: MessageReceiverOptions = {}) {
	const sessionFile = childSessionFile(env);

	if (messagingOff(env) || !sessionFile) return undefined;

	if (isVerifierAttemptSession(sessionFile)) {
		installAttemptIntakeRefusal(pi, inboxPathForSession(sessionFile), options);

		return undefined;
	}

	const place: ReceiverPlace = {
		inbox: inboxPathForSession(sessionFile),
		transcript: sessionFile,
		parent: launchedParent(env),
		tree: launchedTreeDirectory(env),
	};

	const receiver = installInboxReceiver(pi, {
		...options,
		messageFrom: readOwnMessageRules(env).messageFrom,
		place: () => place,
	});

	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "quit" && ctx.sessionManager.getSessionFile() === undefined) removeInbox(place.inbox);
	});

	return receiver;
}
