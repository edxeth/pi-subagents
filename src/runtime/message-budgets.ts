import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Letter } from "../session/inbox.ts";
import { PI_SUBAGENT_TIMEOUT_WRAP_UP } from "../tools/timeout-reminders.ts";
import {
	DUPLICATE_WINDOW_MS,
	PAIR_LETTERS_PER_TASK,
	RECEIVER_BYTES_PER_TASK,
	RECEIVER_LETTERS_PER_TASK,
	WAKES_PER_TASK,
} from "./message-limits.ts";
import {
	recordTaskMessageSpend,
	restoreObservationTask,
	startObservationTask,
	taskMessageSpend,
} from "./observation-ledger.ts";

/**
 * The receiver's per-task message budgets (ADR 0006, "Budgets"): letters per
 * sender, letters and rendered bytes from all senders, wakes, and duplicates.
 * The receiver counts them against its own task and drops a letter that does
 * not fit; every drop names the budget. Only accepted letters count: a drop
 * puts nothing into the receiver's context.
 *
 * The task runs from new task input (a launch, a resume with a new task, the
 * human's prompt) to the next. The spend lives in the session's task record
 * (`observation-ledger.ts`, persisted to `<session file>.task-budget`), so a
 * reload, a resume without a task, and a timeout wrap-up continue it. Letters
 * claimed at session start, before the new task's prompt arrives, count
 * against the task they were sent in.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** Hex digits of the body hash kept per accepted letter; collisions only matter within one sender's 10 s window. */
const FINGERPRINT_HEX_LENGTH = 32;

const BYTES_PER_KIB = 1024;

const RESETS = "it resets when the receiver gets a new task";

const DUPLICATE_DROP =
	"the duplicate budget dropped it: the same text with the same reply_to from this sender within 10 s";

const PAIR_DROP = `the pair budget (${PAIR_LETTERS_PER_TASK} messages from one sender to one receiver per task) is spent; ${RESETS}`;

const RECEIVER_LETTERS_DROP = `the receiver's message budget (${RECEIVER_LETTERS_PER_TASK} messages per task from all senders) is spent; ${RESETS}`;

const WAKE_DROP = `the wake budget (${WAKES_PER_TASK} wakes per task) is spent, and this request would wake the idle receiver; a note does not wake it and still passes; ${RESETS}`;

function receiverBytesDrop(left: number, bytes: number): string {
	return `the receiver's byte budget (${RECEIVER_BYTES_PER_TASK / BYTES_PER_KIB} KiB of rendered messages per task, header included) has ${left} bytes left and this message is ${bytes} bytes; ${RESETS}`;
}

function fingerprintOf(letter: Letter): string {
	return createHash("sha256")
		.update(JSON.stringify([letter.body, letter.replyTo ?? null]))
		.digest("hex")
		.slice(0, FINGERPRINT_HEX_LENGTH);
}

/**
 * Charge a letter the receiver is about to show, or return why it drops the
 * letter. `rendered` is the text the receiver's model would read, header
 * included; `wakes` says whether showing it starts a turn in an idle receiver.
 */
export function admitLetterToTask(letter: Letter, rendered: string, wakes: boolean): string | undefined {
	const spend = taskMessageSpend();
	const fingerprint = fingerprintOf(letter);
	const fromSender = spend.accepted.filter((mark) => mark.sender === letter.from.inbox);

	if (
		fromSender.some(
			(mark) => mark.fingerprint === fingerprint && Math.abs(letter.sentAt - mark.sentAt) <= DUPLICATE_WINDOW_MS,
		)
	) {
		return DUPLICATE_DROP;
	}

	if (fromSender.length >= PAIR_LETTERS_PER_TASK) return PAIR_DROP;

	if (spend.accepted.length >= RECEIVER_LETTERS_PER_TASK) return RECEIVER_LETTERS_DROP;
	const bytes = Buffer.byteLength(rendered, "utf8");
	const left = RECEIVER_BYTES_PER_TASK - spend.bytes;

	if (bytes > left) return receiverBytesDrop(left, bytes);

	if (wakes && spend.wakes >= WAKES_PER_TASK) return WAKE_DROP;

	recordTaskMessageSpend({
		bytes: spend.bytes + bytes,
		wakes: spend.wakes + (wakes ? 1 : 0),
		accepted: [...spend.accepted, { sender: letter.from.inbox, fingerprint, sentAt: letter.sentAt }],
	});

	return undefined;
}

/**
 * Bind the receiver's task to its session: continue the recorded task at
 * every session start (startup, reload, a resume), and start a new one on
 * new task input. Prompts the runtime sends (`source: "extension"`) and the
 * prompt of a timeout wrap-up run start none.
 */
export function installMessageTaskScope(pi: ExtensionAPI, sessionFile: string, env: NodeJS.ProcessEnv): void {
	const wrapUp = env[PI_SUBAGENT_TIMEOUT_WRAP_UP] === "1";

	// A separate handler: an unreadable budget file throws here, and the receiver must still start.
	pi.on("session_start", () => restoreObservationTask(sessionFile));
	pi.on("input", (event) => {
		if (event.source !== "extension" && !wrapUp) startObservationTask(sessionFile);

		return { action: "continue" as const };
	});
}
