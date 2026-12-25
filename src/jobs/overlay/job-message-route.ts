import { type Static, Type } from "typebox";
import type { CheckedLetter } from "../../messaging/letter-sender-bridge.ts";
import type { SendReceipt } from "../../messaging/message-sender.ts";
import type { ParentMessageSink } from "../../messaging/parent-delivery.ts";
import { shownTitle } from "../../text/job-title.ts";
import { formatBinaryBytes } from "../log/background-job-log.ts";
import { isoTime, jobStateLine } from "./job-facts.ts";
import { inlinePlain, multilinePlain } from "../../text/jobs-plain-text.ts";
import { LOG_VIEW_BYTES, type LogEvidence } from "./jobs-source.ts";
import { type JobRoute, jobRoute, type ListedJob } from "./jobs-tree.ts";

export const OPERATOR_MESSAGE_TYPE = "jobs_operator_message";

function bytes(text: string) {
	return Buffer.byteLength(text, "utf8");
}

const CUT = "…";

// WARNING: a command is cut to this many bytes in a message, so that a long one leaves room for the log lines.
const COMMAND_BYTES_MAX = 512;

// WARNING: a job id is short; one longer than this (a hand-edited state file) is clipped so that it never takes the operator's room.
const ID_BYTES_MAX = 64;

// WARNING: a state line carries a failed job's error, which can be any size: it never takes more than this.
const STATE_BYTES_MAX = 240;

// WARNING: a clipped fact shorter than this says nothing: it is left out instead.
const CLIP_BYTES_MIN = 16;

function clipToBytes(text: string, room: number) {
	if (bytes(text) <= room) return text;
	let kept = "";
	let used = 0;
	const cut = bytes(CUT);

	for (const char of text) {
		const size = bytes(char);

		if (used + size + cut > room) break;
		kept += char;
		used += size;
	}

	return `${kept}${CUT}`;
}

interface BodyParts {
	address: string;
	id: string;
	note: string;
	relay: boolean;
	label?: string;
	title?: string;
	state?: string;
	log?: string;
	started?: string;
	command?: string;
	evidence?: string;
}

function assemble(parts: BodyParts) {
	const label = parts.label === undefined ? "" : ` (${parts.label})`;
	const title = parts.title === undefined ? "" : ` "${parts.title}"`;
	const state = parts.state === undefined ? "" : ` (${parts.state})`;

	const head = parts.relay
		? `The operator asks you to pass this on with subagent_message to ${parts.address}${label}, about its job ${parts.id}${title}${state}: ${parts.note}`
		: `The operator, about job ${parts.id}${title}${state}: ${parts.note}`;

	const facts = [
		parts.log === undefined ? undefined : `Log: ${parts.log}`,
		parts.started,
		parts.command === undefined ? undefined : `Command: ${parts.command}`,
		parts.evidence,
	].filter((fact) => fact !== undefined);

	return facts.length === 0 ? head : `${head}\n\n${facts.join("\n")}`;
}

type Clippable = "label" | "title" | "state" | "log" | "started" | "command" | "evidence";

// WARNING: a piece goes in only when the whole body still fits; a clippable one is cut to the room left, never below CLIP_BYTES_MIN.
function addPiece(parts: BodyParts, key: Clippable, text: string, limit: number, clip: boolean) {
	const whole = { ...parts, [key]: text };

	if (bytes(assemble(whole)) <= limit) return whole;

	if (!clip) return parts;
	const overhead = bytes(assemble({ ...parts, [key]: "" })) - bytes(assemble(parts));
	const room = limit - bytes(assemble(parts)) - overhead;

	if (room < CLIP_BYTES_MIN) return parts;
	const clipped = { ...parts, [key]: clipToBytes(text, room) };

	return bytes(assemble(clipped)) <= limit ? clipped : parts;
}

function linesSection(lines: readonly string[], kept: number, logPath: string) {
	const left = lines.length - kept;

	if (kept === 0) return `Its log lines are left out for size; the whole log is ${logPath}.`;
	const shown = lines.slice(-kept).join("\n");
	const counted = `${kept} ${kept === 1 ? "line" : "lines"}`;

	if (left === 0) return `Its last ${counted}:\n${shown}`;

	return `Its last ${counted} (${left} earlier left out for size; the whole log is ${logPath}):\n${shown}`;
}

// WARNING: the same three cases the exit message tells apart (README, exec_command): nothing written, no line break in the window read, a log that cannot be read.
function evidenceText(evidence: LogEvidence, logPath: string) {
	switch (evidence.kind) {
		case "empty":
			return "The log is empty.";
		case "no-line":
			return `No complete line in the last ${formatBinaryBytes(LOG_VIEW_BYTES)} of ${logPath}.`;
		case "unavailable":
			return `The log could not be read: ${inlinePlain(evidence.reason)}.`;
		default:
			return linesSection(evidence.lines, 0, logPath);
	}
}

type BuiltMessage = { kind: "body"; body: string } | { kind: "refused"; reason: string };

export const JOB_LETTER_LIMIT_BYTES = 2048;

// WARNING: a job letter stays within JOB_LETTER_LIMIT_BYTES, so that a chatty log cannot fill the receiver's context. Every body holds the job's id, the operator's note and what the log holds (where the whole log is, when its lines are left out); only a note that cannot fit beside those is refused. Then it grows outward: the title, the state, the relay's label, the facts, then the newest log lines, each only while the whole still fits.
export function operatorMessageBody(
	route: Exclude<JobRoute, { kind: "none" }>,
	job: ListedJob,
	note: string,
	evidence: LogEvidence,
	now: number,
) {
	const limit = JOB_LETTER_LIMIT_BYTES;
	const logPath = inlinePlain(job.logPath);
	const logState = evidenceText(evidence, logPath);

	const core: BodyParts = {
		address: route.kind === "relay" ? route.member.address : "",
		id: clipToBytes(inlinePlain(job.id), ID_BYTES_MAX),
		note: multilinePlain(note),
		relay: route.kind === "relay",
		evidence: evidence.kind === "unavailable" ? clipToBytes(logState, STATE_BYTES_MAX) : logState,
	};

	const over = bytes(assemble(core)) - limit;

	if (over > 0) {
		return {
			kind: "refused",
			reason: `shorten the message by ${over} ${over === 1 ? "byte" : "bytes"} to fit the ${formatBinaryBytes(JOB_LETTER_LIMIT_BYTES)} limit`,
		} satisfies BuiltMessage;
	}

	const ended = job.endedAt === undefined ? "" : `, ended ${isoTime(job.endedAt)}`;
	let parts = job.title === undefined ? core : addPiece(core, "title", shownTitle(job.title), limit, true);

	parts = addPiece(parts, "state", clipToBytes(inlinePlain(jobStateLine(job, now)), STATE_BYTES_MAX), limit, true);

	if (route.kind === "relay") parts = addPiece(parts, "label", route.member.name, limit, true);
	parts = addPiece(parts, "log", logPath, limit, false);
	parts = addPiece(parts, "started", `Started ${isoTime(job.startedAt)}${ended}`, limit, false);
	const command = multilinePlain(job.command.replace(/\n+$/, ""));

	parts = addPiece(parts, "command", clipToBytes(command, COMMAND_BYTES_MAX), limit, true);

	if (evidence.kind === "lines") {
		const lines = evidence.lines.map(inlinePlain);

		for (let kept = lines.length; kept > 0; kept--) {
			const withLines = { ...parts, evidence: linesSection(lines, kept, logPath) };

			if (bytes(assemble(withLines)) <= limit) {
				parts = withLines;
				break;
			}
		}
	}

	// WARNING: the "Log:" fact is dropped when what the log holds already names its path: the path is said once.
	if (parts.log !== undefined && parts.evidence?.includes(logPath) === true) parts = { ...parts, log: undefined };

	return { kind: "body", body: assemble(parts) } satisfies BuiltMessage;
}

export const OPERATOR_MESSAGE_DETAILS = Type.Object({
	id: Type.String(),
	title: Type.Optional(Type.String()),
	text: Type.String(),
});

type OperatorMessageDetails = Static<typeof OPERATOR_MESSAGE_DETAILS>;

// WARNING: the operator's word to this session's own agent: a steer that starts a turn, drawn as "you, about <id>" (the overlay's m, and a note with a move of this session's call).
export function steerOperatorNote(sink: ParentMessageSink, details: OperatorMessageDetails, body: string) {
	sink.sendMessage(
		{ customType: OPERATOR_MESSAGE_TYPE, content: body, display: true, details },
		{ deliverAs: "steer", triggerTurn: true },
	);
}

export type SendResult = { kind: "sent" | "queued" | "error"; text: string };

// WARNING: the published letter sender (src/messaging/letter-sender-bridge.ts), bound to the session that shows the overlay.
export type JobLetterSend = (
	letter: CheckedLetter,
	signal: AbortSignal | undefined,
) => Promise<{ receipt: SendReceipt }>;

type LetterOutcome =
	| { kind: "receipt"; receipt: SendReceipt }
	| { kind: "refused"; reason: string }
	| { kind: "failed"; reason: string };

const REFUSAL_PREFIX = "Refused: ";

// WARNING: the published sender throws its refusals as text with this prefix, before it writes the letter; any other failure may come after the letter went out. Only this function reads that text.
export async function sendJobLetter(send: JobLetterSend, letter: CheckedLetter, signal: AbortSignal | undefined) {
	try {
		return { kind: "receipt", receipt: (await send(letter, signal)).receipt } satisfies LetterOutcome;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		return (
			reason.startsWith(REFUSAL_PREFIX)
				? { kind: "refused", reason: reason.slice(REFUSAL_PREFIX.length) }
				: { kind: "failed", reason }
		) satisfies LetterOutcome;
	}
}

function notSent(reason: string) {
	return { kind: "error", text: `Not sent: ${reason}` } satisfies SendResult;
}

export interface RouteDeps {
	sink: ParentMessageSink;
	letters: JobLetterSend | undefined;
	now: number;
	signal?: AbortSignal;
}

async function deliver(job: ListedJob, text: string, evidence: LogEvidence, deps: RouteDeps) {
	const route = jobRoute(job);

	if (route.kind === "none") return notSent(route.reason);
	const built = operatorMessageBody(route, job, text, evidence, deps.now);

	if (built.kind === "refused") return notSent(built.reason);

	if (route.kind === "own") {
		const details: OperatorMessageDetails = { id: job.id, text };

		if (job.title !== undefined) details.title = job.title;
		steerOperatorNote(deps.sink, details, built.body);

		return { kind: "sent", text: `Sent to ${route.label}` } satisfies SendResult;
	}

	if (deps.letters === undefined) return notSent("this session cannot message its subagents");
	const sent = await sendJobLetter(deps.letters, { to: route.to, body: built.body, kind: "request" }, deps.signal);

	if (sent.kind !== "receipt") return notSent(sent.reason);
	const { receipt } = sent;

	if (receipt.verdict === "accepted") return { kind: "sent", text: `Sent to ${route.label}` } satisfies SendResult;

	if (receipt.verdict === "queued") return { kind: "queued", text: `Queued for ${route.label}` } satisfies SendResult;

	return notSent(receipt.text);
}

// WARNING: every failure of the route, the facts, the sink or the sender becomes a "Not sent" result: the overlay keeps the draft.
export async function sendJobMessage(job: ListedJob, text: string, evidence: LogEvidence, deps: RouteDeps) {
	try {
		return await deliver(job, text, evidence, deps);
	} catch (error) {
		return notSent(error instanceof Error ? error.message : String(error));
	}
}
