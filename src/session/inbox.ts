import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isJsonObject, type JsonObject, parseJson, readJsonNumber, readJsonString } from "./session-json.ts";

/**
 * A tree member's inbox (ADR 0006, "Transport"): the folder
 * `<session file>.inbox/`, beside the `.exit` and `.progress` sidecars.
 * A sender's runtime writes each letter through a temporary file and a rename,
 * so a reader never sees half a letter. The receiver's runtime claims a letter
 * by renaming it into `claimed/`, so two consumers never take one letter, and
 * deletes it only after its own transcript records the letter id. The
 * receiver answers each claim with a receipt in `receipts/<letter id>.json`.
 * All members run as the same user: the modes keep other users out, not other
 * members.
 */

const INBOX_FOLDER_MODE = 0o700;

const LETTER_FILE_MODE = 0o600;

const CLAIMED_FOLDER = "claimed";

const RECEIPTS_FOLDER = "receipts";

const LETTER_FORMAT_VERSION = 1;

/** A letter id: `m-` and 8 lowercase hex digits. */
const LETTER_ID = /^m-[0-9a-f]{8}$/;

/**
 * A letter file name: the zero-padded order time, then the writing process's
 * write sequence, then the letter id. Names sort by arrival, so a correction is
 * never read before the instruction it corrects. The order time is the send
 * time, raised when needed to 1 ms past the newest letter already in the inbox
 * (pending or claimed): a clock that steps backwards, in the same process or in
 * a restarted sender, cannot put a new letter before a queued one. The letter
 * keeps its true send time inside. The sequence only separates letters that two
 * processes write at the same moment, which have no order to keep.
 */
const LETTER_FILE_NAME = /^(\d{15})-\d{12}-(m-[0-9a-f]{8})\.json$/;

const SENT_AT_DIGITS = 15;

/** Room for 10^12 letters from one process; the sequence never wraps in practice. */
const WRITE_SEQUENCE_DIGITS = 12;

/** How many letters this process has written; orders letters with equal send times. */
let writeSequence = 0;

const LETTER_ID_BYTES = 4;

export type MessageKind = "note" | "request" | "question";

/** Who sent a letter, written by the sender's runtime, never by its model. */
export interface LetterSender {
	/** The sender's own inbox: the identity the receiver compares with its own facts. */
	inbox: string;
	name: string;
	/** The sender's agent, or "" for the top-level session. */
	agent: string;
	cwd: string;
}

export interface Letter {
	id: string;
	kind: MessageKind;
	body: string;
	/** The id of the message this one answers. */
	replyTo: string | undefined;
	sentAt: number;
	from: LetterSender;
}

/** A letter the receiver took. The id comes from the file name, so a corrupt letter still has one. */
export interface ClaimedLetter {
	id: string;
	path: string;
}

/**
 * `declined`: the receiver cannot answer a child's question while the child
 * runs (it waits for the child's result, or runs in print mode), so it took
 * the letter out of its inbox unshown and the question travels in the child's
 * "needs input" outcome instead (ADR 0006, "Questions").
 */
export type ReceiptVerdict = "accepted" | "dropped" | "declined";

/**
 * The receiver's answer to one letter: what it did, and its state or the
 * reason it dropped or declined the letter. A receipt from an older receiver
 * may also name a spent per-task budget; the reader ignores it, and the sender
 * treats that drop as a plain drop.
 */
export interface Receipt {
	id: string;
	verdict: ReceiptVerdict;
	detail: string;
}

/** An inbox is the session path plus this suffix. */
const INBOX_SUFFIX = ".inbox";

export function inboxPathForSession(sessionFile: string): string {
	return `${sessionFile}${INBOX_SUFFIX}`;
}

/**
 * The session path an inbox sits beside: the one its member's launch named,
 * where its state file is, also for a `no-session` member. Undefined for an
 * inbox that is not beside a session path (a top-level session without a file).
 */
export function sessionPathForInbox(inbox: string): string | undefined {
	return inbox.endsWith(INBOX_SUFFIX) ? inbox.slice(0, -INBOX_SUFFIX.length) : undefined;
}

/**
 * The value of `PI_SUBAGENT_PARENT_INBOX` for a child of the session with this
 * file. A child compares a letter's sender with it to recognize its parent. It
 * is set at every launch and resume, empty when the parent has no session file,
 * so a value inherited from a grandparent never names the wrong parent.
 */
export function parentInboxEnvValue(parentSessionFile: string | null | undefined): string {
	return parentSessionFile ? inboxPathForSession(parentSessionFile) : "";
}

export function isLetterId(value: string): boolean {
	return LETTER_ID.test(value);
}

export function createLetterId(): string {
	return `m-${randomBytes(LETTER_ID_BYTES).toString("hex")}`;
}

function ensureFolder(path: string): void {
	mkdirSync(path, { recursive: true, mode: INBOX_FOLDER_MODE });
}

/** Create the inbox (mode 0700) when it does not exist yet, so the receiver can watch it. */
export function ensureInbox(inbox: string): void {
	ensureFolder(inbox);
}

/** Write a file through a temporary file in the same folder, so a reader sees all of it or nothing. */
function writeWhole(folder: string, name: string, value: JsonObject): void {
	ensureFolder(folder);
	const temporary = join(folder, `.${name}.${process.pid}.tmp`);

	writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: LETTER_FILE_MODE, flag: "wx" });
	renameSync(temporary, join(folder, name));
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The letter file names in one folder, unsorted; none when the folder does not exist. */
function letterNames(folder: string): string[] {
	try {
		return readdirSync(folder).filter((name) => LETTER_FILE_NAME.test(name));
	} catch (error) {
		if (isMissingFile(error)) return [];

		throw error;
	}
}

/** The newest order time among the letters waiting in an inbox or claimed from it; 0 when there are none. */
function newestQueuedOrderTime(inbox: string): number {
	let newest = 0;

	for (const name of [...letterNames(inbox), ...letterNames(join(inbox, CLAIMED_FOLDER))]) {
		newest = Math.max(newest, Number(LETTER_FILE_NAME.exec(name)?.[1]));
	}

	return newest;
}

/** Put a letter into an inbox, creating the inbox when it does not exist yet. */
export function writeLetter(inbox: string, letter: Letter): void {
	const orderTime = Math.max(letter.sentAt, newestQueuedOrderTime(inbox) + 1);
	writeSequence += 1;
	const sequence = String(writeSequence).padStart(WRITE_SEQUENCE_DIGITS, "0");
	const name = `${String(orderTime).padStart(SENT_AT_DIGITS, "0")}-${sequence}-${letter.id}.json`;
	const from: JsonObject = { ...letter.from };

	writeWhole(inbox, name, {
		version: LETTER_FORMAT_VERSION,
		id: letter.id,
		kind: letter.kind,
		body: letter.body,
		replyTo: letter.replyTo,
		sentAt: letter.sentAt,
		from,
	});
}

/** The file names of the letters waiting in an inbox, oldest first. */
export function listPendingLetters(inbox: string): string[] {
	return letterNames(inbox).toSorted();
}

/**
 * The pending letter `name`, read without claiming it: undefined when it is
 * gone (claimed or withdrawn meanwhile), unreadable, or not a letter name. A
 * pending letter file never changes, so a reader may keep what it read.
 */
export function peekPendingLetter(inbox: string, name: string): Letter | undefined {
	const id = LETTER_FILE_NAME.exec(name)?.[2];

	if (!id) return undefined;

	try {
		return readClaimedLetter({ id, path: join(inbox, name) });
	} catch (error) {
		if (isMissingFile(error)) return undefined;

		throw error;
	}
}

/**
 * Reads each pending letter once while it waits (`peekPendingLetter`: a
 * pending letter file never changes). `keep` forgets every letter that is not
 * among the pending letters of `inbox`: a claimed or withdrawn letter, and the
 * letters of an inbox the reader no longer serves.
 */
export function pendingLetterReader() {
	const read = new Map<string, Letter>();

	return {
		peek(inbox: string, name: string): Letter | undefined {
			const path = join(inbox, name);
			const known = read.get(path);

			if (known) return known;
			const letter = peekPendingLetter(inbox, name);

			if (letter) read.set(path, letter);

			return letter;
		},
		keep(inbox: string, pending: readonly string[]): void {
			const waiting = new Set(pending.map((name) => join(inbox, name)));

			for (const path of read.keys()) if (!waiting.has(path)) read.delete(path);
		},
	};
}

/**
 * How many letters from the sender with inbox `senderInbox` are unread in
 * `inbox`: pending, or claimed and not yet recorded by the receiver's
 * transcript (a claimed letter is deleted once it is). File names carry no
 * sender, so each letter is read; one that moves or goes meanwhile is skipped.
 */
export function countUnreadFrom(inbox: string, senderInbox: string): number {
	const pending = letterNames(inbox).filter((name) => peekPendingLetter(inbox, name)?.from.inbox === senderInbox);

	const claimed = letterNames(join(inbox, CLAIMED_FOLDER)).filter(
		(name) => peekPendingLetter(join(inbox, CLAIMED_FOLDER), name)?.from.inbox === senderInbox,
	);

	return pending.length + claimed.length;
}

/** Take one letter by an atomic rename into `claimed/`; undefined when another consumer took it first. */
export function claimLetter(inbox: string, fileName: string): ClaimedLetter | undefined {
	const id = LETTER_FILE_NAME.exec(fileName)?.[2];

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

	return { id, path };
}

/** Put a claimed letter back among the pending ones, under its own name, for a later drain. */
export function returnClaimedLetter(inbox: string, claimed: ClaimedLetter): void {
	renameSync(claimed.path, join(inbox, basename(claimed.path)));
}

/**
 * The letters in an inbox's `claimed/` folder, oldest first: taken by a
 * receiver whose transcript has not been seen to record them yet (ADR 0006,
 * "Recover"). A receiver that starts takes them over from a crashed process.
 */
export function listClaimedLetters(inbox: string): ClaimedLetter[] {
	const folder = join(inbox, CLAIMED_FOLDER);

	return letterNames(folder)
		.toSorted()
		.flatMap((name) => {
			const id = LETTER_FILE_NAME.exec(name)?.[2];

			return id ? [{ id, path: join(folder, name) }] : [];
		});
}

function readKind(value: string | undefined): MessageKind | undefined {
	return value === "note" || value === "request" || value === "question" ? value : undefined;
}

function readSender(value: JsonObject[string]): LetterSender | undefined {
	if (!isJsonObject(value)) return undefined;
	const inbox = readJsonString(value.inbox);
	const name = readJsonString(value.name);
	const agent = readJsonString(value.agent);
	const cwd = readJsonString(value.cwd);

	if (inbox === undefined || name === undefined || agent === undefined || cwd === undefined) return undefined;

	return { inbox, name, agent, cwd };
}

/** The claimed letter, or undefined when it is corrupt: unreadable JSON, a missing field, or an id that is not its file's. */
export function readClaimedLetter(claimed: ClaimedLetter): Letter | undefined {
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

	return { id: claimed.id, kind, body, replyTo, sentAt, from };
}

/** Remove an inbox with every letter, claimed letter and receipt in it; a missing inbox is fine. */
export function removeInbox(inbox: string): void {
	rmSync(inbox, { recursive: true, force: true });
}

export function deleteClaimedLetter(path: string): void {
	rmSync(path, { force: true });
	rmSync(acceptedMarkerPath(path), { force: true });
}

/** Beside the claimed file; its name does not match `LETTER_FILE_NAME`, so no listing takes it for a letter. */
function acceptedMarkerPath(claimedPath: string): string {
	return `${claimedPath}.accepted`;
}

/**
 * Record that intake accepted a claimed letter, before it is shown: a receiver
 * that takes the claim over after a crash then shows it again instead of
 * deciding its intake a second time (`src/runtime/question-intake.ts`).
 * `deleteClaimedLetter` removes the mark with the letter.
 */
export function markClaimAccepted(claimed: ClaimedLetter): void {
	writeFileSync(acceptedMarkerPath(claimed.path), "", { mode: LETTER_FILE_MODE });
}

export function isClaimAccepted(claimed: ClaimedLetter): boolean {
	return existsSync(acceptedMarkerPath(claimed.path));
}

/**
 * Take back a letter that no receiver has claimed yet, by the same atomic
 * rename a claim uses, to a name no reader lists. True when the sender took it
 * back; false when a receiver claimed it first (or it is gone).
 */
export function withdrawLetter(inbox: string, id: string): boolean {
	const name = letterNames(inbox).find((candidate) => LETTER_FILE_NAME.exec(candidate)?.[2] === id);

	if (!name) return false;
	const withdrawn = join(inbox, `.${name}.${process.pid}.withdrawn`);

	try {
		renameSync(join(inbox, name), withdrawn);
	} catch (error) {
		if (isMissingFile(error)) return false;

		throw error;
	}

	rmSync(withdrawn, { force: true });

	return true;
}

export function writeReceipt(inbox: string, receipt: Receipt): void {
	writeWhole(join(inbox, RECEIPTS_FOLDER), `${receipt.id}.json`, { ...receipt });
}

function readVerdict(value: string | undefined): ReceiptVerdict | undefined {
	return value === "accepted" || value === "dropped" || value === "declined" ? value : undefined;
}

/** The receipt for one letter, removed as it is read; undefined while the receiver has not written it. */
export function takeReceipt(inbox: string, id: string): Receipt | undefined {
	const path = join(inbox, RECEIPTS_FOLDER, `${id}.json`);
	let text;

	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return undefined;

		throw error;
	}

	rmSync(path, { force: true });
	const value = parseJson(text);
	const verdict = isJsonObject(value) ? readVerdict(readJsonString(value.verdict)) : undefined;
	const detail = isJsonObject(value) ? readJsonString(value.detail) : undefined;

	if (!verdict || detail === undefined) throw new Error(`Unreadable message receipt: ${path}`);

	return { id, verdict, detail };
}

/** Remove receipts older than `maxAgeMs`: their sender stopped waiting and will never read them. */
export function pruneStaleReceipts(inbox: string, maxAgeMs: number): void {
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
