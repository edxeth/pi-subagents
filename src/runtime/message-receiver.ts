import { type FSWatcher, watch } from "node:fs";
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
	deleteClaimedLetter,
	ensureInbox,
	inboxPathForSession,
	isLetterId,
	type Letter,
	listPendingLetters,
	readClaimedLetter,
	removeInbox,
	writeReceipt,
} from "../session/inbox.ts";
import { createRecordedLetterScanner } from "../session/inbox-transcript.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { installAttemptIntakeRefusal } from "./attempt-intake-refusal.ts";
import { admitLetterToTask } from "./message-budgets.ts";
import { type EnvelopeSender, renderMessageEnvelope, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import { messageFamily } from "./message-family.ts";
import { bodySizeRefusal, envelopeSizeRefusal } from "./message-limits.ts";
import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import {
	AGENTLESS_SUBAGENT,
	childFacts,
	launchedParentAgent,
	type MemberFacts,
	type MemberRelation,
	parentFactsFromAgent,
	readOwnMessageRules,
	ruleMatches,
} from "./message-rules.ts";
import { type DeliveryState, type DeliveryStateSlot, trackDeliveryState } from "./receiver-delivery-state.ts";
import { installTaskScope } from "./task-scope.ts";
import { noteShownLetter } from "./open-question.ts";
import { questionDecline } from "./question-intake.ts";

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
 * (`PI_SUBAGENT_PARENT_INBOX`) or from a child this session launched
 * (`message-family.ts`: running, ended, or recorded in its transcript); any
 * other sender is dropped. The relation comes from these facts, never from a
 * letter field.
 *
 * At intake the receiver checks its own `message-from` rule first (the
 * rules a subagent launched with, `all` for the top-level session), then the
 * question and `reply_to` placement, then the body and envelope size, then
 * whether it can answer a child's question live (`question-intake.ts`), then
 * the per-task budgets (`message-budgets.ts`), so a letter the rule refuses
 * spends no budget.
 *
 * It lives in the child extension graph, so it loads no typebox, pi-ai or
 * pi-tui, and every handle it opens is `unref()`'d and closed at
 * `session_shutdown`: Pi's print mode returns without `process.exit`, so a
 * live handle would keep a `pi -p` child, and the parent waiting for its exit,
 * alive forever.
 *
 * The transcript check reads only what Pi appended since the last check
 * (`inbox-transcript.ts`). It stops for a letter once a run that started after
 * the letter was shown has settled: every way of showing a letter (a steer, a
 * wake, a quiet append, the closing cutoff) has recorded it by then, unless
 * Escape cleared the queued steer. Such a letter stays in `claimed/`.
 *
 * Out of scope here: showing claimed letters again after a crash, an Escape or
 * a reload (ticket 05).
 */

/** The backstop poll beside the folder watcher, which can miss events (network folders, a recreated inbox). */
const INBOX_POLL_INTERVAL_MS = 1000;

/**
 * What one process keeps across `/reload`: one consumer, the claimed letters
 * not yet found in the transcript, and the delivery state (`receiver-delivery-state.ts`).
 */
interface ReceiverSlot extends DeliveryStateSlot {
	active: { close(): void } | undefined;
	/** Letter id to claimed path. */
	unacknowledged: Map<string, string>;
	/** Letter id to the run count (`DeliveryState.runs`) when it was shown; optional for a slot an older runtime made. */
	shownAtRun?: Map<string, number>;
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

/** The details of a delivered letter; `letterId` is what the transcript check matches. */
interface IncomingMessageDetails {
	letterId: string;
	kind: Letter["kind"];
	relation: MemberRelation;
	from: { name: string; agent: string };
	replyTo: string | undefined;
}

type IncomingMessage = Omit<CustomMessageEntryDraft, "type"> & { details: IncomingMessageDetails };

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

/** The receipt state for a child whose parent waits for its result (ADR 0006, "Receipts"). */
const AWAITED_STATE = "waiting for your result; your parent reads this after you finish";

/** The receipt state while the operator's stop holds (ADR 0006, "Interactive, run just stopped by Escape"). */
const STOPPED_STATE = "recorded without a turn because the session was stopped";

/** The name the top-level session writes into its letters (`src/tools/parent-messaging.ts`). */
const TOP_LEVEL_NAME = "root";

/**
 * Who sent a letter, from this receiver's own facts: `facts` is what its
 * `message-from` rule matches; `shownAs` the name and agent the envelope
 * shows; `awaited` when this session waits for that child's result.
 */
type KnownSender = EnvelopeSender & { facts: MemberFacts; shownAs: Letter["from"]; awaited: boolean };

/**
 * The drop reason for a sender that is neither this session's parent nor a
 * child it launched: such a member matches no selector until the tree
 * directory exists (ticket 12).
 */
function unknownSenderRefusal(messageFrom: MessageRule): string {
	return `the sender is neither this agent's parent nor one of its children, and its message-from rule (${formatMessageRule(messageFrom)}) does not allow it`;
}

/** How the receiver finds its session when it claims a letter: the closing cutoff, or what `DeliveryState` says. */
type ClaimState = "cutoff" | "running" | "idle";

/**
 * Whether showing a letter starts a turn: a request or a question that arrives
 * while an interactive receiver is idle and the operator has not just stopped it.
 */
function wouldWake(letter: Letter, phase: DrainPhase, state: ClaimState, current: ExtensionContext, stopped: boolean) {
	return phase === "live" && letter.kind !== "note" && state === "idle" && !stopped && !isOneShot(current);
}

/** Why the receiver drops a letter at intake, or undefined; `envelope` is the text it would show. */
function intakeRefusal(
	letter: Letter,
	sender: KnownSender,
	envelope: string,
	messageFrom: MessageRule,
): string | undefined {
	if (!ruleMatches(messageFrom, sender.facts)) {
		return `its message-from rule (${formatMessageRule(messageFrom)}) does not allow its ${sender.relation}`;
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

	const slot: ReceiverSlot = (globalThis.piSubagentsMessageReceiverV1 ??= {
		active: undefined,
		unacknowledged: new Map(),
	});

	const delivery: DeliveryState = trackDeliveryState(pi, slot);
	const scanner = createRecordedLetterScanner(SUBAGENT_MESSAGE_CUSTOM_TYPE);

	const openTools = new Map<string, { name: string; startedAt: number }>();
	let ctx: ExtensionContext | undefined;
	let place: ReceiverPlace | undefined;
	let watcher: FSWatcher | undefined;
	let poll: ReturnType<typeof setInterval> | undefined;
	let cutOff = false;

	function stopWatching(): void {
		watcher?.close();
		watcher = undefined;
		clearInterval(poll);
		poll = undefined;
	}

	const consumer = { close: stopWatching };

	/**
	 * The sender as this receiver knows it: its parent or a child this process
	 * launched; undefined for anyone else. The rule facts and the shown identity
	 * come from the launch (the parent's agent) or the launch record (the
	 * child's name and agent), never from the letter; only a parent's name,
	 * which no launch passes, is the letter's own.
	 */
	function senderOf(letter: Letter, here: ReceiverPlace, current: ExtensionContext): KnownSender | undefined {
		const { parent } = here;

		if (parent !== undefined && letter.from.inbox === parent.inbox) {
			const facts = parentFactsFromAgent(parent.agent);
			const name = facts.root ? TOP_LEVEL_NAME : letter.from.name;

			return {
				relation: "parent",
				facts,
				shownAs: { ...letter.from, name, agent: parent.agent ?? letter.from.agent },
				awaited: false,
			};
		}

		const child = messageFamily()?.childByInbox(letter.from.inbox, current.sessionManager, here.inbox);

		return (
			child && {
				relation: "child",
				id: child.id,
				facts: childFacts(child.agent),
				shownAs: { ...letter.from, name: child.name, agent: child.agent ?? AGENTLESS_SUBAGENT },
				awaited: child.awaited,
			}
		);
	}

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
	 * receiver's state. Returns false, without claiming, while the session is
	 * busy without a run: the letter and the ones after it wait in the inbox.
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
		const letter = readClaimedLetter(claimed);
		const sender = letter && senderOf(letter, here, current);

		const drop = (reason: string) => {
			deleteClaimedLetter(claimed.path);
			writeReceipt(here.inbox, { id: claimed.id, verdict: "dropped", detail: reason });
		};

		if (!letter || !sender) {
			drop(letter ? unknownSenderRefusal(options.messageFrom) : "the letter could not be read");

			return true;
		}

		const content = renderMessageEnvelope({ ...letter, from: sender.shownAs }, current.cwd, sender);
		const wakes = wouldWake(letter, phase, activity, current, delivery.stopped());

		const intake = intakeRefusal(letter, sender, content, options.messageFrom);

		const decline =
			intake === undefined ? questionDecline(letter, sender.relation, sender.awaited, isOneShot(current)) : undefined;

		if (decline) {
			deleteClaimedLetter(claimed.path);
			writeReceipt(here.inbox, { id: claimed.id, verdict: "declined", detail: decline });

			return true;
		}

		// The budgets charge only a letter that passes intake (ticket 06), so a letter the rule refuses spends nothing.
		const refusal = intake ?? admitLetterToTask(letter, content, wakes);

		if (refusal) {
			drop(refusal);

			return true;
		}

		const message: IncomingMessage = {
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
		};

		const state = show(message, activity, drafts, wakes);
		noteShownLetter(letter, sender.relation);
		slot.unacknowledged.set(letter.id, claimed.path);
		(slot.shownAtRun ??= new Map()).set(letter.id, delivery.runs());
		// The parent's sync wait holds the steer until the child's result is in; say so instead of the open tool.
		writeReceipt(here.inbox, { id: letter.id, verdict: "accepted", detail: sender.awaited ? AWAITED_STATE : state });

		return true;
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
	function acknowledgeRecorded(): void {
		const transcript = place?.transcript;

		if (slot.unacknowledged.size === 0 || !transcript) return;
		const pending = new Set(slot.unacknowledged.keys());

		for (const id of scanner.scan(transcript, pending)) {
			deleteClaimedLetter(slot.unacknowledged.get(id) ?? "");
			slot.unacknowledged.delete(id);
			slot.shownAtRun?.delete(id);
		}
	}

	/** Stop checking the letters a settled run that started after them did not record; they stay claimed. */
	function forgetUnrecorded(): void {
		const shownAtRun = (slot.shownAtRun ??= new Map());

		for (const id of slot.unacknowledged.keys()) {
			const shown = shownAtRun.get(id);

			// A letter an older runtime showed: from now on, like a letter shown now.
			if (shown === undefined) shownAtRun.set(id, delivery.runs());
			else if (shown < delivery.runs()) {
				slot.unacknowledged.delete(id);
				shownAtRun.delete(id);
			}
		}
	}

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

		if (!ctx || !here || poll || cutOff) return;
		// One consumer per process: a runtime that missed its shutdown stops claiming now.
		slot.active?.close();
		slot.active = consumer;
		(options.prepareInbox ?? ensureInbox)(here.inbox);
		drain("start");

		watcher = watch(here.inbox, () => runInBackground(() => drain("live")));
		watcher.on("error", () => {
			// The inbox was removed or cannot be watched; the poll below still runs.
			watcher?.close();
			watcher = undefined;
		});
		watcher.unref();
		poll = setInterval(
			() =>
				runInBackground(() => {
					drain("live");
					acknowledgeRecorded();
				}),
			pollIntervalMs,
		);
		poll.unref();
	}

	pi.on("session_start", (_event, startCtx) => {
		// One consumer per process: a runtime that missed its shutdown stops claiming now.
		slot.active?.close();
		ctx = startCtx;
		place = options.place(startCtx);
		cutOff = false;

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

	pi.on("agent_settled", () => {
		acknowledgeRecorded();
		forgetUnrecorded();
	});

	pi.on("agent_end", () => openTools.clear());

	// The closing cutoff (ADR 0006): a print-mode run drains its inbox once just
	// before it settles and takes one more request to read what it drained.
	// Letters that arrive later stay queued for a resume.
	pi.on("agent_before_settle", (event, settleCtx): AgentBeforeSettleEventResult | undefined => {
		if (!isOneShot(settleCtx) || cutOff || !poll) return undefined;
		ctx = settleCtx;
		cutOff = true;
		stopWatching();
		const entries = drain("cutoff");

		// Pi replaces the boundary's entries with a handler's list, so keep what earlier handlers drafted.
		return entries.length > 0 ? { entries: [...event.entries, ...entries], continue: true } : undefined;
	});

	pi.on("session_shutdown", () => {
		stopWatching();

		if (slot.active === consumer) slot.active = undefined;
		ctx = undefined;
		acknowledgeRecorded();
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
