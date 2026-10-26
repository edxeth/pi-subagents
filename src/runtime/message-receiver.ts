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
	writeReceipt,
} from "../session/inbox.ts";
import { findRecordedLetterIds } from "../session/inbox-transcript.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { renderMessageEnvelope, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import { admitLetterToTask } from "./message-budgets.ts";
import { bodySizeRefusal, envelopeSizeRefusal } from "./message-limits.ts";
import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import { type MemberRelation, parentFacts, readOwnMessageRules, ruleMatches } from "./message-rules.ts";
import { installTaskScope } from "./task-scope.ts";

/**
 * The child side of tree messaging (ADR 0006): it claims letters from the
 * child's own inbox, drops the ones its rules refuse, shows the rest to the
 * model as a `subagent_message` custom message, answers each letter with a
 * receipt, and deletes a claimed letter once the transcript records it.
 *
 * It lives in the child extension graph, so it loads no typebox, pi-ai or
 * pi-tui, and every handle it opens is `unref()`'d and closed at
 * `session_shutdown`: Pi's print mode returns without `process.exit`, so a
 * live handle would keep a `pi -p` child, and the parent waiting for its exit,
 * alive forever.
 *
 * Out of scope here: showing claimed letters again after a crash, an Escape or
 * a reload (ticket 05), and letters from children (ticket 04). At intake the
 * receiver checks its own `message-from` rule first, then the letter's shape
 * and size, then the per-task budgets (`message-budgets.ts`), so a letter the
 * rule refuses spends no budget.
 */

/** The backstop poll beside the folder watcher, which can miss events (network folders, a recreated inbox). */
const INBOX_POLL_INTERVAL_MS = 1000;

/** What one process keeps across `/reload`: one consumer, and the claimed letters not yet found in the transcript. */
interface ReceiverSlot {
	active: { close(): void } | undefined;
	/** Letter id to claimed path. */
	unacknowledged: Map<string, string>;
}

declare global {
	/** Versioned like `piSubagentsParentDeliveryV1`: the runtimes before and after a reload share it. */
	var piSubagentsMessageReceiverV1: ReceiverSlot | undefined;
}

export interface MessageReceiverOptions {
	pollIntervalMs?: number;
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

/**
 * Why this agent's `message-from` rule drops a letter, or undefined. The
 * receiver knows only its parent (through `PI_SUBAGENT_PARENT_INBOX`); any
 * other sender matches no selector until the tree directory exists (ticket 12).
 * The top-level session writes an empty agent into its letters.
 */
function senderRuleRefusal(letter: Letter, relation: MemberRelation, messageFrom: MessageRule): string | undefined {
	const sender =
		relation === "parent"
			? parentFacts({ root: letter.from.agent === "", agent: letter.from.agent || undefined })
			: undefined;

	if (sender && ruleMatches(messageFrom, sender)) return undefined;
	const rule = formatMessageRule(messageFrom);

	return sender
		? `its message-from rule (${rule}) does not allow its parent`
		: `the sender is not this agent's parent, and its message-from rule (${rule}) does not allow it`;
}

/** Whether showing a letter starts a turn: a request that arrives while an interactive receiver is idle. */
function wouldWake(kind: Letter["kind"], phase: DrainPhase, current: ExtensionContext): boolean {
	return phase === "live" && kind === "request" && current.isIdle() && !isOneShot(current);
}

/** Why the receiver drops a letter at intake, or undefined; `envelope` is the text it would show. */
function intakeRefusal(
	letter: Letter,
	relation: MemberRelation,
	envelope: string,
	messageFrom: MessageRule,
): string | undefined {
	const ruleRefusal = senderRuleRefusal(letter, relation, messageFrom);

	if (ruleRefusal) return ruleRefusal;

	// The sender's tool refuses this too; a letter written by any other means is dropped here.
	if (letter.kind === "question") return "a question goes only from a child to its own parent";

	// The envelope header names the reply id; any other text there would add context outside the body cap.
	if (letter.replyTo !== undefined && !isLetterId(letter.replyTo)) {
		return "its reply_to is not a message id (m- and 8 hex digits)";
	}

	return bodySizeRefusal(letter.body) ?? envelopeSizeRefusal(envelope, letter.body);
}

/**
 * Install the receiver for this child session. Nothing is installed when
 * messaging is off (`PI_SUBAGENT_DISABLE_MESSAGING=1`), outside a subagent, or
 * in an `llm-as-a-verifier` attempt, which has no inbox (attempts stay independent).
 */
export function installMessageReceiver(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv,
	options: MessageReceiverOptions = {},
): void {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1" || !sessionFile || isVerifierAttemptSession(sessionFile)) return;

	const transcript: string = sessionFile;
	// The parent passes its inbox at launch and resume; an empty value means the child cannot recognize its parent.
	const parentInbox = env.PI_SUBAGENT_PARENT_INBOX || undefined;
	const { messageFrom } = readOwnMessageRules(env);
	const inbox = inboxPathForSession(sessionFile);
	const pollIntervalMs = options.pollIntervalMs ?? INBOX_POLL_INTERVAL_MS;
	installTaskScope(pi, env);
	const slot = (globalThis.piSubagentsMessageReceiverV1 ??= { active: undefined, unacknowledged: new Map() });
	const openTools = new Map<string, { name: string; startedAt: number }>();
	let ctx: ExtensionContext | undefined;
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

	function relationOf(letter: Letter): MemberRelation {
		return parentInbox !== undefined && letter.from.inbox === parentInbox ? "parent" : "other";
	}

	function busyState(): string {
		let oldest: { name: string; startedAt: number } | undefined;

		for (const tool of openTools.values()) if (!oldest || tool.startedAt < oldest.startedAt) oldest = tool;

		return oldest ? `running ${oldest.name} for ${formatAge(Date.now() - oldest.startedAt)}` : "working";
	}

	/** Show one accepted letter and return the receiver state its receipt names. */
	function show(
		message: IncomingMessage,
		phase: DrainPhase,
		current: ExtensionContext,
		drafts: CustomMessageEntryDraft[],
		wakes: boolean,
	) {
		if (phase === "cutoff") {
			drafts.push({ type: "custom_message", ...message });

			return "finishing; it reads this before its run ends";
		}

		if (!current.isIdle()) {
			// Seen at the next tool boundary; a steer waits behind a running tool call.
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });

			return busyState();
		}

		if (wakes) {
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });

			return "idle; this request starts a turn";
		}

		// A note, a print-mode session, or session start: recorded without a turn, read at the next one.
		pi.sendMessage(message, { triggerTurn: false });

		return "idle; it reads this at its next turn";
	}

	function drain(phase: DrainPhase): CustomMessageEntryDraft[] {
		const drafts: CustomMessageEntryDraft[] = [];
		const current = ctx;

		if (!current || (cutOff && phase !== "cutoff")) return drafts;

		for (const name of listPendingLetters(inbox)) {
			const claimed = claimLetter(inbox, name);

			if (!claimed) continue;
			const letter = readClaimedLetter(claimed);
			const relation = letter ? relationOf(letter) : "other";
			const content = letter ? renderMessageEnvelope(letter, current.cwd) : "";
			const wakes = letter !== undefined && wouldWake(letter.kind, phase, current);

			const refusal = letter
				? (intakeRefusal(letter, relation, content, messageFrom) ?? admitLetterToTask(letter, content, wakes))
				: "the letter could not be read";

			if (!letter || refusal) {
				deleteClaimedLetter(claimed.path);
				writeReceipt(inbox, { id: claimed.id, verdict: "dropped", detail: refusal ?? "" });
				continue;
			}

			const message: IncomingMessage = {
				customType: SUBAGENT_MESSAGE_CUSTOM_TYPE,
				content,
				display: true,
				details: {
					letterId: letter.id,
					kind: letter.kind,
					relation,
					from: { name: letter.from.name, agent: letter.from.agent },
					replyTo: letter.replyTo,
				},
			};

			const state = show(message, phase, current, drafts, wakes);
			slot.unacknowledged.set(letter.id, claimed.path);
			writeReceipt(inbox, { id: letter.id, verdict: "accepted", detail: state });
		}

		return drafts;
	}

	/** Delete the claimed letters the transcript now records. */
	function acknowledgeRecorded(): void {
		if (slot.unacknowledged.size === 0) return;
		const pending = new Set(slot.unacknowledged.keys());

		for (const id of findRecordedLetterIds(transcript, SUBAGENT_MESSAGE_CUSTOM_TYPE, pending)) {
			deleteClaimedLetter(slot.unacknowledged.get(id) ?? "");
			slot.unacknowledged.delete(id);
		}
	}

	/** Timer and watcher callbacks have no caller to throw to; an uncaught error would end the child. */
	function runInBackground(operation: () => void): void {
		try {
			operation();
		} catch (error) {
			console.error(`pi-subagents: reading the inbox ${inbox} failed: ${String(error)}`);
		}
	}

	pi.on("session_start", (_event, startCtx) => {
		// One consumer per process: a runtime that missed its shutdown stops claiming now.
		slot.active?.close();
		slot.active = consumer;
		ctx = startCtx;
		cutOff = false;
		ensureInbox(inbox);
		drain("start");

		watcher = watch(inbox, () => runInBackground(() => drain("live")));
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
	});

	pi.on("tool_execution_start", (event: ToolExecutionStartEvent) => {
		// Calls nested inside a script are part of the outer call the receipt names.
		if (!event.parentToolCallId) openTools.set(event.toolCallId, { name: event.toolName, startedAt: Date.now() });
	});

	pi.on("tool_execution_end", (event: ToolExecutionEndEvent) => {
		openTools.delete(event.toolCallId);
	});

	pi.on("turn_end", () => acknowledgeRecorded());

	pi.on("agent_end", () => openTools.clear());

	// The closing cutoff (ADR 0006): a print-mode run drains its inbox once just
	// before it settles and takes one more request to read what it drained.
	// Letters that arrive later stay queued for a resume.
	pi.on("agent_before_settle", (event, settleCtx): AgentBeforeSettleEventResult | undefined => {
		if (!isOneShot(settleCtx) || cutOff) return undefined;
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
}
