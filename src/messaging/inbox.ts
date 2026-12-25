import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	isJsonObject,
	type JsonObject,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
} from "../session/session-json.ts";
import { sessionSidecarPath } from "../session/session-sidecars.ts";
import {
	acceptedMarkerName,
	CLAIMED_FOLDER,
	LETTER_ID_BYTES,
	LETTER_ID_PREFIX,
	letterFileName,
	readLetterFileName,
	receiptFileName,
	RECEIPTS_FOLDER,
	temporaryFileName,
	withdrawnFileName,
} from "../session/inbox-names.ts";

const INBOX_FOLDER_MODE = 0o700;

const LETTER_FILE_MODE = 0o600;

const LETTER_FORMAT_VERSION = 1;

let writeSequence = 0;

// WARNING: a reader before "interrupt" or "background" existed drops such a letter as unreadable and writes a "dropped" receipt.
export type MessageKind = "note" | "request" | "question" | "interrupt" | "background";

// WARNING: written by the runtime of a sender (the operator's overlay), never from a model's tool arguments.
export type LetterOrigin = "operator";

// WARNING: written by the runtime of a sender (the operator's overlay) from the call it showed, never from a model's tool arguments; a receiver moves only that call or nothing.
export interface MoveTarget {
	callId: string;
	// WARNING: the invocation nonce of the receiver's state file: a later call that reuses the id has another nonce, so the receiver refuses it (review F3).
	invocation: string;
}

export interface LetterSender {
	inbox: string;
	name: string;
	agent: string;
	cwd: string;
}

export interface Letter {
	id: string;
	kind: MessageKind;
	body: string;
	replyTo: string | undefined;
	sentAt: number;
	from: LetterSender;
	origin?: LetterOrigin;
	target?: MoveTarget;
}

export interface ClaimedLetter {
	id: string;
	path: string;
}

export type ReceiptVerdict = "accepted" | "dropped" | "declined";

export interface Receipt {
	id: string;
	verdict: ReceiptVerdict;
	detail: string;
}

const INBOX_SUFFIX = ".inbox";

export function inboxPathForSession(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "inbox");
}

export function sessionPathForInbox(inbox: string) {
	return inbox.endsWith(INBOX_SUFFIX) ? inbox.slice(0, -INBOX_SUFFIX.length) : undefined;
}

export function createLetterId() {
	return `${LETTER_ID_PREFIX}${randomBytes(LETTER_ID_BYTES).toString("hex")}`;
}

function ensureFolder(path: string) {
	mkdirSync(path, { recursive: true, mode: INBOX_FOLDER_MODE });
}

export function ensureInbox(inbox: string) {
	ensureFolder(inbox);
}

function writeWhole(folder: string, name: string, value: JsonObject) {
	ensureFolder(folder);
	const temporary = join(folder, temporaryFileName(name));

	writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: LETTER_FILE_MODE, flag: "wx" });
	renameSync(temporary, join(folder, name));
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function letterNames(folder: string) {
	try {
		return readdirSync(folder).filter((name) => readLetterFileName(name) !== undefined);
	} catch (error) {
		if (isMissingFile(error)) return [];

		throw error;
	}
}

function newestQueuedOrderTime(inbox: string) {
	let newest = 0;

	for (const name of [...letterNames(inbox), ...letterNames(join(inbox, CLAIMED_FOLDER))]) {
		newest = Math.max(newest, readLetterFileName(name)?.orderTime ?? 0);
	}

	return newest;
}

export function writeLetter(inbox: string, letter: Letter) {
	const orderTime = Math.max(letter.sentAt, newestQueuedOrderTime(inbox) + 1);
	writeSequence += 1;
	const from: JsonObject = { ...letter.from };

	const value: JsonObject = {
		version: LETTER_FORMAT_VERSION,
		id: letter.id,
		kind: letter.kind,
		body: letter.body,
		replyTo: letter.replyTo,
		sentAt: letter.sentAt,
		from,
	};

	if (letter.origin !== undefined) value.origin = letter.origin;

	if (letter.target !== undefined) value.target = { ...letter.target };
	writeWhole(inbox, letterFileName(orderTime, writeSequence, letter.id), value);
}

export function listPendingLetters(inbox: string) {
	return letterNames(inbox).toSorted();
}

export function peekPendingLetter(inbox: string, name: string) {
	const id = readLetterFileName(name)?.id;

	if (!id) return undefined;

	try {
		return readClaimedLetter({ id, path: join(inbox, name) }) satisfies Letter | undefined;
	} catch (error) {
		if (isMissingFile(error)) return undefined;

		throw error;
	}
}

export function pendingLetterReader() {
	const read = new Map<string, Letter>();

	return {
		peek(inbox: string, name: string) {
			const path = join(inbox, name);
			const known = read.get(path);

			if (known) return known satisfies Letter | undefined;
			const letter = peekPendingLetter(inbox, name);

			if (letter) read.set(path, letter);

			return letter satisfies Letter | undefined;
		},
		keep(inbox: string, pending: readonly string[]) {
			const waiting = new Set(pending.map((name) => join(inbox, name)));

			for (const path of read.keys()) if (!waiting.has(path)) read.delete(path);
		},
	};
}

export function countUnreadFrom(inbox: string, senderInbox: string) {
	const pending = letterNames(inbox).filter((name) => peekPendingLetter(inbox, name)?.from.inbox === senderInbox);

	const claimed = letterNames(join(inbox, CLAIMED_FOLDER)).filter(
		(name) => peekPendingLetter(join(inbox, CLAIMED_FOLDER), name)?.from.inbox === senderInbox,
	);

	return pending.length + claimed.length;
}

export function claimLetter(inbox: string, fileName: string) {
	const id = readLetterFileName(fileName)?.id;

	if (!id) return undefined;
	const claimedFolder = join(inbox, CLAIMED_FOLDER);
	ensureFolder(claimedFolder);
	const path = join(claimedFolder, fileName);

	try {
		renameSync(join(inbox, fileName), path);
	} catch (error) {
		if (isMissingFile(error)) return undefined;

		throw error;
	}

	return { id, path } satisfies ClaimedLetter | undefined;
}

export function listClaimedLetters(inbox: string) {
	const folder = join(inbox, CLAIMED_FOLDER);

	return letterNames(folder)
		.toSorted()
		.flatMap((name) => {
			const id = readLetterFileName(name)?.id;

			return id ? [{ id, path: join(folder, name) }] : [];
		}) satisfies ClaimedLetter[];
}

function readKind(value: string | undefined) {
	return (
		value === "note" || value === "request" || value === "question" || value === "interrupt" || value === "background"
			? value
			: undefined
	) satisfies MessageKind | undefined;
}

function readSender(value: JsonObject[string]) {
	if (!isJsonObject(value)) return undefined;
	const inbox = readJsonString(value.inbox);
	const name = readJsonString(value.name);
	const agent = readJsonString(value.agent);
	const cwd = readJsonString(value.cwd);

	if (inbox === undefined || name === undefined || agent === undefined || cwd === undefined) return undefined;

	return { inbox, name, agent, cwd } satisfies LetterSender | undefined;
}

function readTarget(value: JsonObject[string]) {
	if (!isJsonObject(value)) return undefined;
	const callId = readJsonString(value.callId);
	const invocation = readJsonString(value.invocation);

	if (!callId || !invocation) return undefined;

	return { callId, invocation } satisfies MoveTarget;
}

export function readClaimedLetter(claimed: ClaimedLetter) {
	let value;

	try {
		value = parseJson(readFileSync(claimed.path, "utf8"));
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}

	if (!isJsonObject(value) || value.version !== LETTER_FORMAT_VERSION) return undefined;
	const kind = readKind(readJsonString(value.kind));
	const body = readJsonString(value.body);
	const sentAt = readJsonNumber(value.sentAt);
	const from = readSender(value.from);
	const replyTo = value.replyTo === undefined ? undefined : readJsonString(value.replyTo);

	if (value.id !== claimed.id || !kind || body === undefined || sentAt === undefined || !from) return undefined;

	if (value.replyTo !== undefined && replyTo === undefined) return undefined;
	const target = value.target === undefined ? undefined : readTarget(value.target);

	// WARNING: a target that cannot be read makes the letter unreadable: read as absent, it would let the move fall back to another call.
	if (value.target !== undefined && target === undefined) return undefined;
	const letter: Letter = { id: claimed.id, kind, body, replyTo, sentAt, from };

	if (value.origin === "operator") letter.origin = "operator";

	if (target !== undefined) letter.target = target;

	return letter satisfies Letter | undefined;
}

export function removeInbox(inbox: string) {
	rmSync(inbox, { recursive: true, force: true });
}

export function deleteClaimedLetter(path: string) {
	rmSync(path, { force: true });
	rmSync(acceptedMarkerName(path), { force: true });
}

export function markClaimAccepted(claimed: ClaimedLetter) {
	writeFileSync(acceptedMarkerName(claimed.path), "", { mode: LETTER_FILE_MODE });
}

export function isClaimAccepted(claimed: ClaimedLetter) {
	return existsSync(acceptedMarkerName(claimed.path));
}

export function withdrawLetter(inbox: string, id: string) {
	const name = letterNames(inbox).find((candidate) => readLetterFileName(candidate)?.id === id);

	if (!name) return false;
	const withdrawn = join(inbox, withdrawnFileName(name));

	try {
		renameSync(join(inbox, name), withdrawn);
	} catch (error) {
		if (isMissingFile(error)) return false;

		throw error;
	}

	rmSync(withdrawn, { force: true });

	return true;
}

export function writeReceipt(inbox: string, receipt: Receipt) {
	writeWhole(join(inbox, RECEIPTS_FOLDER), receiptFileName("letter", receipt.id), { ...receipt });
}

export function settleClaimedLetter(inbox: string, claimed: ClaimedLetter, verdict: ReceiptVerdict, detail: string) {
	deleteClaimedLetter(claimed.path);
	writeReceipt(inbox, { id: claimed.id, verdict, detail });
}

function takeReceiptFile(path: string) {
	let text;

	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return undefined;

		throw error;
	}

	rmSync(path, { force: true });

	return text;
}

interface MovedCallFacts {
	callId: string;
	jobId: string;
	command: string;
	ranMs: number;
	nested: boolean;
	otherCalls: string[];
	stoppable: boolean;
}

type MoveVerdict = ({ moved: true } & MovedCallFacts) | { moved: false; reason: string };

export type MoveReceipt =
	| ({ kind: "moved" } & MovedCallFacts)
	| { kind: "not moved"; reason: string }
	| { kind: "unreadable"; reason: string };

function encodeMoveReceipt(id: string, verdict: MoveVerdict) {
	if (!verdict.moved) return { moved: false, reason: verdict.reason, id } satisfies JsonObject;
	const { callId, jobId, command, ranMs, nested, otherCalls, stoppable } = verdict;

	return { moved: true, callId, jobId, command, ranMs, nested, otherCalls, stoppable, id } satisfies JsonObject;
}

export function writeMoveReceipt(inbox: string, id: string, verdict: MoveVerdict) {
	writeWhole(join(inbox, RECEIPTS_FOLDER), receiptFileName("move", id), encodeMoveReceipt(id, verdict));
}

export function takeMoveReceipt(inbox: string, id: string) {
	const path = join(inbox, RECEIPTS_FOLDER, receiptFileName("move", id));
	const text = takeReceiptFile(path);

	return text === undefined ? undefined : decodeMoveReceipt(text, path);
}

function stringsOf(value: JsonObject[string]) {
	if (!Array.isArray(value)) return undefined;
	const strings = value.map((item) => readJsonString(item));

	return strings.every((item) => item !== undefined) ? strings : undefined;
}

function decodeMoved(value: JsonObject) {
	const callId = readJsonString(value.callId);
	const jobId = readJsonString(value.jobId);
	const command = readJsonString(value.command);
	const ranMs = readJsonNumber(value.ranMs);
	const otherCalls = stringsOf(value.otherCalls);
	const nested = readJsonBoolean(value.nested);
	const stoppable = readJsonBoolean(value.stoppable);

	if (!callId || !jobId || command === undefined || ranMs === undefined || !Number.isFinite(ranMs) || ranMs < 0) {
		return undefined;
	}

	if (nested === undefined || stoppable === undefined || otherCalls === undefined) return undefined;

	return { kind: "moved", callId, jobId, command, ranMs, nested, otherCalls, stoppable } satisfies MoveReceipt;
}

// WARNING: a receipt proves only what it decodes to: a moved one without its job and facts, or a refusal without its reason, is unreadable, never a refusal (review F5).
function decodeMoveReceipt(text: string, path: string) {
	let value;

	try {
		value = parseJson(text);
	} catch (error) {
		if (error instanceof SyntaxError)
			return { kind: "unreadable", reason: `Unreadable move receipt: ${path} (not JSON)` } satisfies MoveReceipt;

		throw error;
	}

	const incomplete = {
		kind: "unreadable",
		reason: `Unreadable move receipt: ${path} (no verdict with its facts)`,
	} satisfies MoveReceipt;

	if (!isJsonObject(value)) return incomplete;

	if (value.moved === true) return decodeMoved(value) ?? incomplete;
	const reason = readJsonString(value.reason);

	return value.moved === false && reason ? ({ kind: "not moved", reason } satisfies MoveReceipt) : incomplete;
}

export function writeInterruptAck(inbox: string, id: string, resumedAt: number) {
	writeWhole(join(inbox, RECEIPTS_FOLDER), receiptFileName("interrupt", id), { id, resumedAt });
}

export function takeInterruptAck(inbox: string, id: string) {
	const path = join(inbox, RECEIPTS_FOLDER, receiptFileName("interrupt", id));
	const text = takeReceiptFile(path);

	if (text === undefined) return undefined;
	const value = parseJson(text);
	const resumedAt = isJsonObject(value) ? readJsonNumber(value.resumedAt) : undefined;

	if (resumedAt === undefined) throw new Error(`Unreadable interrupt acknowledgement: ${path}`);

	return resumedAt;
}

function readVerdict(value: string | undefined) {
	return (value === "accepted" || value === "dropped" || value === "declined" ? value : undefined) satisfies
		| ReceiptVerdict
		| undefined;
}

export function takeReceipt(inbox: string, id: string) {
	const path = join(inbox, RECEIPTS_FOLDER, receiptFileName("letter", id));
	const text = takeReceiptFile(path);

	if (text === undefined) return undefined;
	const value = parseJson(text);
	const verdict = isJsonObject(value) ? readVerdict(readJsonString(value.verdict)) : undefined;
	const detail = isJsonObject(value) ? readJsonString(value.detail) : undefined;

	if (!verdict || detail === undefined) throw new Error(`Unreadable message receipt: ${path}`);

	return { id, verdict, detail } satisfies Receipt | undefined;
}

export function pruneStaleReceipts(inbox: string, maxAgeMs: number) {
	const folder = join(inbox, RECEIPTS_FOLDER);
	let names;

	try {
		names = readdirSync(folder);
	} catch (error) {
		if (isMissingFile(error)) return;

		throw error;
	}

	const cutoff = Date.now() - maxAgeMs;

	for (const name of names) {
		const path = join(folder, name);

		const modifiedAt = statSync(path, { throwIfNoEntry: false })?.mtimeMs;

		if (modifiedAt !== undefined && modifiedAt < cutoff) rmSync(path, { force: true });
	}
}
