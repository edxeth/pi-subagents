import type {
	AgentBeforeSettleEventResult,
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
	type ClaimedLetter,
	claimLetter,
	deleteClaimedLetter,
	ensureInbox,
	inboxPathForSession,
	isLetterId,
	type Letter,
	listPendingLetters,
	readClaimedLetter,
	removeInbox,
	returnClaimedLetter,
	writeReceipt,
} from "../session/inbox.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { installAttemptIntakeRefusal } from "./attempt-intake-refusal.ts";
import { type IncomingMessage, type RecoverySlot, trackClaimedLetters } from "./claimed-letter-recovery.ts";
import { admitLetterToTask } from "./message-budgets.ts";
import { type KnownSender, knownSenderOf, unknownSenderRefusal } from "./letter-sender-identity.ts";
import { renderMessageEnvelope, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import { bodySizeRefusal, envelopeSizeRefusal } from "./message-limits.ts";
import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import { launchedParentAgent, readOwnMessageRules, ruleMatches } from "./message-rules.ts";
import {
	type DeliveryState,
	type DeliveryStateSlot,
	type ReceiverActivity,
	trackDeliveryState,
} from "./receiver-delivery-state.ts";
import { installTaskScope } from "./task-scope.ts";
import { launchedTreeDirectory } from "./tree-membership.ts";
import { answersAwaitedQuestion, answersOpenQuestion, noteShownLetter } from "./open-question.ts";
import { replyStanding } from "./reply-standing.ts";
import { noteChildQuestionShown } from "./unanswered-child-questions.ts";
import { declineQuestion, noteAcceptedQuestion, type ReceiverTurns, recoveredLetter } from "./question-intake.ts";
import { durableTurnEnabled, reportingChildren, wakeDurableTurn } from "./durable-turn.ts";
import { type InboxWatch, watchInboxFolder } from "./inbox-watch.ts";
import { outstandingWork } from "./outstanding-work.ts";

/**
 * The receiving side of tree messaging (ADR 0006): it claims letters from the
 * session's own inbox, drops the ones its rules refuse, shows the rest to the
 * model as a `subagent_message` custom message, answers each letter with a
 * receipt, and deletes a claimed letter once the transcript records it.
 *
 * A subagent's receiver reads its inbox from session start
 * (`installMessageReceiver`, from the child extension graph); a top-level
 * session's receiver starts at its first launch (`installInboxReceiver`,
 * wired in `src/tools/parent-messaging.ts`). Letters come from the parent
 * (`PI_SUBAGENT_PARENT_INBOX`), from a child this session launched, or from
 * another member the tree directory records (`letter-sender-identity.ts`);
 * any other sender is dropped. The relation comes from these facts, never
 * from a letter field.
 *
 * At intake the receiver checks its own `message-from` rule first (the
 * rules a subagent launched with, `all` for the top-level session), then the
 * question and `reply_to` placement, then the body and envelope size, then
 * whether it can answer a child's question live (`question-intake.ts`), then
 * the per-task budgets (`message-budgets.ts`), so a letter the rule refuses
 * spends no budget. The parent's answer to this member's own open question
 * spends no wake, and wakes an idle child that stays open for it whatever its
 * kind (ticket 14, `open-question.ts`); a reply that is late or repeats an
 * answer is marked in its envelope (`reply-standing.ts`).
 *
 * It lives in the child extension graph, so it loads no typebox, pi-ai or
 * pi-tui, and every handle it opens is `unref()`'d and closed at
 * `session_shutdown`: Pi's print mode returns without `process.exit`, so a
 * live handle would keep a `pi -p` child, and the parent waiting for its exit,
 * alive forever.
 *
 * A claimed letter is deleted once the transcript file records it, and shown
 * again when the session should hold it and does not: after a crash, an
 * Escape that cleared a queued steer, or a reload (`claimed-letter-recovery.ts`).
 */

/** The backstop poll beside the folder watcher, which can miss events (network folders, a recreated inbox). */
const INBOX_POLL_INTERVAL_MS = 1000;

/**
 * What one process keeps across `/reload`: one consumer, the shown letters
 * not yet found in the transcript (`claimed-letter-recovery.ts`), and the
 * delivery state (`receiver-delivery-state.ts`).
 */
interface ReceiverSlot extends DeliveryStateSlot, RecoverySlot {
	active: { close(): void } | undefined;
}

declare global {
	/** Versioned like `piSubagentsParentDeliveryV1`: the runtimes before and after a reload share it. */
	var piSubagentsMessageReceiverV1: ReceiverSlot | undefined;
}

export interface MessageReceiverOptions {
	pollIntervalMs?: number;
}

/** A subagent's parent as its launch names it. */
interface LaunchedParent {
	/** The parent's inbox, which identifies letters from the parent. */
	inbox: string;
	/** The parent's agent from `PI_SUBAGENT_PARENT_AGENT`: "" is the top-level session; undefined a launch from before it. */
	agent: string | undefined;
}

/** Where a receiver reads, from the session it serves. */
export interface ReceiverPlace {
	inbox: string;
	/** The session file whose transcript records shown letters; undefined when the session writes none. */
	transcript: string | undefined;
	/** Undefined for a top-level session, or a subagent whose launch named no parent inbox. */
	parent: LaunchedParent | undefined;
	/** The tree directory that places every other member; undefined when this session has none. */
	tree: string | undefined;
}

export interface InboxReceiverOptions extends MessageReceiverOptions {
	/** This session's own `message-from` rule, which every letter must pass first. */
	messageFrom: MessageRule;
	/** The place for the session that just started. */
	place(ctx: ExtensionContext): ReceiverPlace;
	/** Whether to read the inbox of the session that just started from its start on; otherwise `start()` begins it. */
	startsAtSessionStart(ctx: ExtensionContext): boolean;
	/** Create the inbox before the first watch; the default creates it with mode 0700 when missing. */
	prepareInbox?: (inbox: string) => void;
}

export interface InboxReceiver {
	/** Begin reading the inbox of the current session; nothing happens before session start or when already reading. */
	start: () => void;
}

/** When a letter is shown: at session start, while the run goes on, or in the print-mode closing cutoff. */
type DrainPhase = "start" | "live" | "cutoff";

const BUSY_UNIT_SECONDS = 60;

function formatAge(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));

	if (seconds < BUSY_UNIT_SECONDS) return `${seconds}s`;

	return `${Math.floor(seconds / BUSY_UNIT_SECONDS)}m ${seconds % BUSY_UNIT_SECONDS}s`;
}

/** Print and JSON modes run one prompt and exit; nobody can start another turn in them. */
function isOneShot(ctx: ExtensionContext): boolean {
	return ctx.mode === "print" || ctx.mode === "json";
}

/** How this session takes turns, for a child's question (`question-intake.ts`). */
function receiverTurns(ctx: ExtensionContext): ReceiverTurns {
	if (!isOneShot(ctx)) return "interactive";

	return durableTurnEnabled(ctx.mode) ? "durable-turn" : "one-shot";
}

/** The receipt state for a child whose parent waits for its result (ADR 0006, "Receipts"). */
const AWAITED_STATE = "waiting for your result; your parent reads this after you finish";

/** The receipt state while the operator's stop holds (ADR 0006, "Interactive, run just stopped by Escape"). */
const STOPPED_STATE = "recorded without a turn because the session was stopped";

/** Drop a claimed letter at intake: delete it and answer its sender with a "dropped" receipt. */
function dropLetter(inbox: string, claimed: ClaimedLetter, reason: string): void {
	deleteClaimedLetter(claimed.path);
	writeReceipt(inbox, { id: claimed.id, verdict: "dropped", detail: reason });
}

/** How the receiver finds its session when it claims a letter: the closing cutoff, or what `DeliveryState` says. */
type ClaimState = "cutoff" | "running" | "idle";

/**
 * Whether showing a letter starts a turn: a request or a question that arrives
 * while an interactive receiver is idle and the operator has not just stopped it.
 */
function wouldWake(
	kind: Letter["kind"],
	phase: DrainPhase,
	state: ClaimState | ReceiverActivity,
	current: ExtensionContext,
	stopped: boolean,
) {
	return phase === "live" && kind !== "note" && state === "idle" && !stopped && !isOneShot(current);
}

/** Why the receiver drops a letter at intake, or undefined; `envelope` is the text it would show. */
function intakeRefusal(
	letter: Letter,
	sender: KnownSender,
	envelope: string,
	messageFrom: MessageRule,
): string | undefined {
	if (!ruleMatches(messageFrom, sender.facts)) {
		const who = sender.relation === "other" ? "this member of its tree" : `its ${sender.relation}`;

		return `its message-from rule (${formatMessageRule(messageFrom)}) does not allow ${who}`;
	}

	// The sender's tool refuses this too; a letter written by any other means is dropped here.
	if (letter.kind === "question" && sender.relation !== "child")
		return "a question goes only from a child to its own parent";

	// The envelope header names the reply id; any other text there would add context outside the body cap.
	if (letter.replyTo !== undefined && !isLetterId(letter.replyTo)) {
		return "its reply_to is not a message id (m- and 8 hex digits)";
	}

	return bodySizeRefusal(letter.body) ?? envelopeSizeRefusal(envelope, letter.body);
}

/**
 * Install a receiver for the session this extension runtime serves. Handlers
 * are registered now; the inbox is read from session start when
 * `startsAtSessionStart()` says so, otherwise from `start()`.
 */
export function installInboxReceiver(pi: ExtensionAPI, options: InboxReceiverOptions): InboxReceiver {
	const pollIntervalMs = options.pollIntervalMs ?? INBOX_POLL_INTERVAL_MS;

	const slot: ReceiverSlot = (globalThis.piSubagentsMessageReceiverV1 ??= { active: undefined });

	const delivery: DeliveryState = trackDeliveryState(pi, slot);

	const recovery = trackClaimedLetters(slot, {
		pi,
		runs: () => delivery.runs(),
		wakes: (message, current) =>
			wouldWake(message.details.kind, "live", delivery.activity(current), current, delivery.stopped()),
	});

	const openTools = new Map<string, { name: string; startedAt: number }>();
	let ctx: ExtensionContext | undefined;
	let place: ReceiverPlace | undefined;
	let watching: InboxWatch | undefined;
	let cutOff = false;
	/** A settle boundary skipped the closing cutoff because the durable turn held the run for its children. */
	let cutoffDeferred = false;
	/** Ends the subscription to launches and exits of children, which can undo a cutoff (`reopenAfterCutoff`). */
	let unsubscribeRunning: (() => void) | undefined;

	function stopWatching(): void {
		watching?.close();
		watching = undefined;
	}

	const consumer = { close: stopWatching };

	function busyState(): string {
		let oldest: { name: string; startedAt: number } | undefined;

		for (const tool of openTools.values()) if (!oldest || tool.startedAt < oldest.startedAt) oldest = tool;

		return oldest ? `running ${oldest.name} for ${formatAge(Date.now() - oldest.startedAt)}` : "working";
	}

	/** Show one accepted letter and return the receiver state its receipt names. */
	function show(message: IncomingMessage, state: ClaimState, drafts: CustomMessageEntryDraft[], wakes: boolean) {
		if (state === "cutoff") {
			drafts.push({ type: "custom_message", ...message });

			return "finishing; it reads this before its run ends";
		}

		if (state === "running") {
			// Seen at the next tool boundary; a steer waits behind a running tool call.
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
			// A print-mode run held for its children continues with it (`durable-turn.ts`).
			wakeDurableTurn();

			return busyState();
		}

		if (wakes) {
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });

			return "idle; this request starts a turn";
		}

		// A note, a print-mode session, session start, or a stopped session: recorded without a turn, read at the next one.
		pi.sendMessage(message, { triggerTurn: false });

		return delivery.stopped() ? STOPPED_STATE : "idle; it reads this at its next turn";
	}

	/**
	 * Claim one letter: drop it with a receipt, or show it and answer with the
	 * receiver's state. Returns false while the session is busy without a run,
	 * and in the start drain for the answer a reloaded hold waits for: the
	 * letter and the ones after it wait in the inbox.
	 */
	function take(
		name: string,
		phase: DrainPhase,
		current: ExtensionContext,
		here: ReceiverPlace,
		drafts: CustomMessageEntryDraft[],
	): boolean {
		// Decided per letter: a wake for the letter before this one has just made the session busy.
		const activity = phase === "cutoff" ? "cutoff" : delivery.activity(current);

		if (activity === "held") return false;
		const claimed = claimLetter(here.inbox, name);

		if (!claimed) return true;
		const rebuilt = rebuild(claimed, here, current);

		if ("refusal" in rebuilt) {
			dropLetter(here.inbox, claimed, rebuilt.refusal);

			return true;
		}

		const { message, content, letter, sender } = rebuilt;

		// The start drain never wakes; the answer a hold kept across a /reload waits for the live drain, after the
		// new runtime has re-armed the hold (`answer-hold.ts`). The letters after it wait with it, in order.
		if (phase === "start" && answersAwaitedQuestion(letter, sender.relation)) {
			returnClaimedLetter(here.inbox, claimed);

			return false;
		}

		// A child's question this session cannot answer while the child runs leaves unshown (`question-intake.ts`).
		if (declineQuestion(here.inbox, claimed, letter, sender, receiverTurns(current))) return true;

		// The answer an idle child stays open for wakes it whatever its kind (ticket 14).
		const kind = answersAwaitedQuestion(letter, sender.relation) ? "request" : letter.kind;
		const wakes = wouldWake(kind, phase, activity, current, delivery.stopped());
		// The budgets charge only a letter that passes intake (ticket 06), so a letter the rule refuses spends nothing.
		// The answer to this member's own question spends no wake: the member asked for it (ADR 0006, "Budgets").
		const refusal = admitLetterToTask(letter, content, wakes && !answersOpenQuestion(letter, sender.relation));

		if (refusal) {
			dropLetter(here.inbox, claimed, refusal);

			return true;
		}

		noteAcceptedQuestion(claimed, letter);
		const state = show(message, activity, drafts, wakes);
		noteShownLetter(letter, sender.relation);
		noteChildQuestionShown(letter, sender.relation);
		recovery.track(here.inbox, claimed, message, wakes);
		// The parent's sync wait holds the steer until the child's result is in; say so instead of the open tool.
		writeReceipt(here.inbox, { id: letter.id, verdict: "accepted", detail: sender.awaited ? AWAITED_STATE : state });

		return true;
	}

	/** The message that shows a claimed letter, or why intake drops it; the budgets are charged separately, once. */
	function rebuild(
		claimed: ClaimedLetter,
		here: ReceiverPlace,
		current: ExtensionContext,
	): { message: IncomingMessage; content: string; letter: Letter; sender: KnownSender } | { refusal: string } {
		const letter = readClaimedLetter(claimed);

		if (!letter) return { refusal: "the letter could not be read" };
		const sender = knownSenderOf(letter, here, current.sessionManager);

		if (!sender) return { refusal: unknownSenderRefusal(options.messageFrom) };
		const standing = replyStanding(letter, sender.relation, current.sessionManager.getEntries());
		const content = renderMessageEnvelope({ ...letter, from: sender.shownAs }, current.cwd, sender, standing);
		const refusal = intakeRefusal(letter, sender, content, options.messageFrom);

		if (refusal) return { refusal };

		return {
			message: {
				customType: SUBAGENT_MESSAGE_CUSTOM_TYPE,
				content,
				display: true,
				details: {
					letterId: letter.id,
					kind: letter.kind,
					relation: sender.relation,
					from: { name: sender.shownAs.name, agent: sender.shownAs.agent },
					replyTo: letter.replyTo,
				},
			},
			content,
			letter,
			sender,
		};
	}

	function drain(phase: DrainPhase): CustomMessageEntryDraft[] {
		const drafts: CustomMessageEntryDraft[] = [];
		const current = ctx;
		const here = place;

		if (!current || !here || (cutOff && phase !== "cutoff")) return drafts;

		for (const name of listPendingLetters(here.inbox)) {
			if (!take(name, phase, current, here, drafts)) break;
		}

		return drafts;
	}

	/** Delete the claimed letters the transcript now records. */
	const acknowledgeRecorded = () => recovery.acknowledge(place?.transcript);

	const drainLive = () => runInBackground(() => drain("live"));

	const backstop = () =>
		runInBackground(() => {
			drain("live");
			acknowledgeRecorded();
		});

	/** Timer and watcher callbacks have no caller to throw to; an uncaught error would end the session. */
	function runInBackground(operation: () => void): void {
		try {
			operation();
		} catch (error) {
			console.error(`pi-subagents: reading the inbox ${place?.inbox ?? ""} failed: ${String(error)}`);
		}
	}

	function start(): void {
		const here = place;
		const current = ctx;

		if (!current || !here || watching || cutOff) return;
		// One consumer per process: a runtime that missed its shutdown stops claiming now.
		slot.active?.close();
		slot.active = consumer;
		(options.prepareInbox ?? ensureInbox)(here.inbox);
		// Claimed letters first: they arrived before every letter still waiting.
		recovery.recover(
			current,
			here,
			(claimed) => recoveredLetter(rebuild(claimed, here, current), here.inbox, claimed, receiverTurns(current)),
			(claimed, reason) => dropLetter(here.inbox, claimed, reason),
		);
		drain("start");
		watching = watchInboxFolder(here.inbox, drainLive, backstop, pollIntervalMs);
	}

	/**
	 * Undo a closing cutoff of a durable-turn run whose continuation launched or
	 * resumed a child: that boundary was not the run's last after all. The
	 * cutoff can come at the boundary of the last report, before Pi continues
	 * the run with it (the durable turn ends its hold first when it is loaded
	 * first). Letters that arrived meanwhile wait in the inbox and are shown now.
	 */
	function reopenAfterCutoff(): void {
		const here = place;

		if (!cutOff || !ctx || !here || watching || !isOneShot(ctx) || !durableTurnEnabled(ctx.mode)) return;

		if (reportingChildren() === 0) return;
		cutOff = false;
		slot.active?.close();
		slot.active = consumer;
		watching = watchInboxFolder(here.inbox, drainLive, backstop, pollIntervalMs);
		drain("live");
	}

	pi.on("session_start", (_event, startCtx) => {
		// One consumer per process: a runtime that missed its shutdown stops claiming now.
		slot.active?.close();
		ctx = startCtx;
		place = options.place(startCtx);
		cutOff = false;
		recovery.keepOnly(place.inbox);
		unsubscribeRunning?.();
		unsubscribeRunning = outstandingWork.subscribeRunning(() => runInBackground(reopenAfterCutoff));

		if (options.startsAtSessionStart(startCtx)) start();
	});

	pi.on("tool_execution_start", (event: ToolExecutionStartEvent) => {
		// Calls nested inside a script are part of the outer call the receipt names.
		if (!event.parentToolCallId) openTools.set(event.toolCallId, { name: event.toolName, startedAt: Date.now() });
	});

	pi.on("tool_execution_end", (event: ToolExecutionEndEvent) => {
		openTools.delete(event.toolCallId);
	});

	pi.on("turn_end", () => acknowledgeRecorded());

	pi.on("agent_settled", (event, settledCtx) => {
		// A settle that was in flight during a reload reaches the replaced runtime (no `ctx`) with an invalid context.
		if (!ctx || !place) return;
		acknowledgeRecorded();
		recovery.settled(settledCtx, place, event.aborted);

		// The durable turn ended without a boundary that cut off (its last child left without a report): stop now.
		if (cutoffDeferred && isOneShot(settledCtx) && !cutOff) {
			cutOff = true;
			stopWatching();
		}
	});

	pi.on("agent_end", () => openTools.clear());

	// The closing cutoff (ADR 0006): a print-mode run drains its inbox once just
	// before it settles and takes one more request to read what it drained.
	// Letters that arrive later stay queued for a resume. While children still
	// report to this session, the durable turn holds the run instead
	// (`durable-turn.ts`) and this receiver keeps showing letters as steers; the
	// cutoff comes at the boundary after the last child has reported. When the
	// run goes on after that boundary and launches or resumes a child, the
	// cutoff is undone (`reopenAfterCutoff`).
	pi.on("agent_before_settle", (event, settleCtx): AgentBeforeSettleEventResult | undefined => {
		if (!isOneShot(settleCtx) || cutOff || !watching) return undefined;

		if (durableTurnEnabled(settleCtx.mode) && reportingChildren() > 0) {
			cutoffDeferred = true;

			return undefined;
		}

		ctx = settleCtx;
		cutOff = true;
		stopWatching();
		const entries = drain("cutoff");

		// Pi replaces the boundary's entries with a handler's list, so keep what earlier handlers drafted.
		return entries.length > 0 ? { entries: [...event.entries, ...entries], continue: true } : undefined;
	});

	pi.on("session_shutdown", (event, shutdownCtx) => {
		stopWatching();
		unsubscribeRunning?.();
		unsubscribeRunning = undefined;

		if (slot.active === consumer) slot.active = undefined;
		ctx = undefined;
		acknowledgeRecorded();

		// The check of a settle this runtime will see only after the reload made its context invalid.
		if (event.reason === "reload" && place) recovery.reloading(shutdownCtx, place);
	});

	return { start };
}

/**
 * Install the receiver for this child session. Nothing is installed when
 * messaging is off (`PI_SUBAGENT_DISABLE_MESSAGING=1`) or outside a subagent.
 * An `llm-as-a-verifier` attempt gets a receiver that only refuses
 * (`attempt-intake-refusal.ts`): attempts stay independent.
 */
export function installMessageReceiver(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv,
	options: MessageReceiverOptions = {},
): void {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1" || !sessionFile) return;

	if (isVerifierAttemptSession(sessionFile)) {
		installAttemptIntakeRefusal(pi, inboxPathForSession(sessionFile), options);

		return;
	}

	// The parent passes its inbox and agent at launch, resume and wrap-up; an empty inbox means the child cannot
	// recognize its parent.
	const parentInbox = env.PI_SUBAGENT_PARENT_INBOX || undefined;

	const place: ReceiverPlace = {
		inbox: inboxPathForSession(sessionFile),
		transcript: sessionFile,
		parent: parentInbox ? { inbox: parentInbox, agent: launchedParentAgent(env) } : undefined,
		tree: launchedTreeDirectory(env),
	};

	// Before the receiver: its session_start restores the task the drain at session start charges.
	installTaskScope(pi, env);
	installInboxReceiver(pi, {
		...options,
		// The rule this child launched with, from `PI_SUBAGENT_MESSAGE_FROM`.
		messageFrom: readOwnMessageRules(env).messageFrom,
		place: () => place,
		startsAtSessionStart: () => true,
	});

	// ADR 0006, "Session without a file": a no-session child (Pi's in-memory session, which reports no file) writes
	// no transcript and cannot be resumed, so its letters die with its process. Registered after the receiver, whose
	// shutdown stops claiming first. A reload keeps the process and the receiver.
	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "quit" && ctx.sessionManager.getSessionFile() === undefined) removeInbox(place.inbox);
	});
}
