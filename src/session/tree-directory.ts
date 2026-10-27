import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isJsonObject, type JsonObject, parseJson, readJsonNumber, readJsonString } from "./session-json.ts";

/**
 * The tree directory (ADR 0006, "Transport", Metadata log; ticket 12): one
 * folder per subagent tree, under the top-level session's artifact folder
 * (`src/runtime/tree-identity.ts` picks it). It holds no letters (each member's
 * inbox sits beside its session file), only:
 *
 * - `members/<member id>.json`: one member record per member, written by the
 *   member's own runtime when its state changes (start, resume, exit). There is
 *   no heartbeat: a record that says "running" for a process that no longer
 *   exists is read as exited (`src/runtime/tree-view.ts`).
 * - `names/<member id>.json`: per sender, the member each name it messaged
 *   last resolved to, so a name that now points to another member is refused.
 * - `log.jsonl`: one line of metadata per message (sender, receiver, id, kind,
 *   bytes, verdict, time), never the body.
 *
 * Folders are created with mode 0700 and files with mode 0600; records are
 * written through a temporary file and a rename, like letters
 * (`src/session/inbox.ts`), so a reader never sees half a record. All members
 * run as the same user: the modes keep other users out, not other members.
 *
 * Typebox-free and Pi-free: the child extension graph reads and writes it.
 */

const FOLDER_MODE = 0o700;

const FILE_MODE = 0o600;

const MEMBERS_FOLDER = "members";

const NAMES_FOLDER = "names";

const LOG_FILE = "log.jsonl";

const RECORD_FORMAT_VERSION = 1;

/** Hex digits of the member id: 32 bits, unique enough within one tree. */
const MEMBER_ID_HEX_LENGTH = 8;

const MEMBER_ID = /^[0-9a-f]{8}$/;

/** The member id of the top-level session; its address `root` names it too. */
export const ROOT_MEMBER_ID = "root";

/** What one member's runtime writes about itself. */
export interface MemberRecord {
	/** `ROOT_MEMBER_ID` for the top-level session, otherwise `memberIdForInbox(inbox)`. */
	id: string;
	/** The handle; "root" for the top-level session. */
	name: string;
	/** The agent file the member was launched from; undefined for the top-level session and a launch without one. */
	agent: string | undefined;
	/** The member's inbox, which identifies it in the letters it sends. */
	inbox: string;
	/** The inbox of the member that launched or last resumed it; undefined for the top-level session. */
	parentInbox: string | undefined;
	/** The session file a resume needs; undefined for a session that keeps none (`no-session`, `pi --no-session`). */
	sessionFile: string | undefined;
	cwd: string;
	/** The launch-time rules, as an agent file writes them (`formatMessageRule`). */
	messageTo: string;
	messageFrom: string;
	state: "running" | "exited";
	/** The process that wrote the record; a "running" record whose process is gone is exited. */
	pid: number;
	updatedAt: number;
}

/** One line of the metadata log. */
export interface MessageLogEntry {
	time: number;
	/** Member ids. */
	sender: string;
	receiver: string;
	/** The letter id; undefined for a message refused before a letter existed. */
	id: string | undefined;
	kind: string;
	/** UTF-8 bytes of the body. */
	bytes: number;
	verdict: "accepted" | "queued" | "dropped" | "declined" | "refused";
	/** Why, where the verdict alone does not say: a question declined without a letter because the parent process is gone. */
	detail?: string;
}

/**
 * A member's id, from its inbox, which sits beside its session file: the same
 * session file keeps the same id across resumes, and the parent knows the id
 * before the child starts.
 */
export function memberIdForInbox(inbox: string): string {
	return createHash("sha256").update(inbox).digest("hex").slice(0, MEMBER_ID_HEX_LENGTH);
}

function ensureFolder(path: string): void {
	mkdirSync(path, { recursive: true, mode: FOLDER_MODE });
}

function writeWhole(folder: string, name: string, value: JsonObject): void {
	ensureFolder(folder);
	const temporary = join(folder, `.${name}.${process.pid}.tmp`);

	writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: FILE_MODE });
	renameSync(temporary, join(folder, name));
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The text of a file, or undefined when it does not exist. */
function readOptional(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return undefined;

		throw error;
	}
}

/** A member or sender id that may name a file: the root id or 8 hex digits, never a path. */
function isMemberId(id: string): boolean {
	return id === ROOT_MEMBER_ID || MEMBER_ID.test(id);
}

function assertMemberId(id: string): void {
	if (!isMemberId(id)) throw new Error(`Not a tree member id: ${JSON.stringify(id)}.`);
}

export function writeMemberRecord(directory: string, record: MemberRecord): void {
	assertMemberId(record.id);
	writeWhole(join(directory, MEMBERS_FOLDER), `${record.id}.json`, {
		version: RECORD_FORMAT_VERSION,
		...record,
	});
}

function readState(value: string | undefined): MemberRecord["state"] | undefined {
	return value === "running" || value === "exited" ? value : undefined;
}

/** A record, or undefined for one that is corrupt or claims an id its inbox does not give. */
function readRecord(text: string, fileId: string): MemberRecord | undefined {
	let value;

	try {
		value = parseJson(text);
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}

	if (!isJsonObject(value) || value.version !== RECORD_FORMAT_VERSION) return undefined;
	const id = readJsonString(value.id);
	const name = readJsonString(value.name);
	const inbox = readJsonString(value.inbox);
	const cwd = readJsonString(value.cwd);
	const messageTo = readJsonString(value.messageTo);
	const messageFrom = readJsonString(value.messageFrom);
	const state = readState(readJsonString(value.state));
	const pid = readJsonNumber(value.pid);
	const updatedAt = readJsonNumber(value.updatedAt);

	if (id !== fileId || !name || !inbox || cwd === undefined || !messageTo || !messageFrom || !state) return undefined;

	if (pid === undefined || updatedAt === undefined) return undefined;

	// The root record is the only one without a parent, and every other id is its inbox's.
	const parentInbox = readJsonString(value.parentInbox);

	if (id === ROOT_MEMBER_ID ? parentInbox !== undefined : id !== memberIdForInbox(inbox) || !parentInbox) {
		return undefined;
	}

	return {
		id,
		name,
		agent: readJsonString(value.agent) || undefined,
		inbox,
		parentInbox,
		sessionFile: readJsonString(value.sessionFile) || undefined,
		cwd,
		messageTo,
		messageFrom,
		state,
		pid,
		updatedAt,
	};
}

/** Every readable member record; a corrupt record is skipped, as if that member had not written one yet. */
export function readMemberRecords(directory: string): MemberRecord[] {
	const folder = join(directory, MEMBERS_FOLDER);
	let names: string[];

	try {
		names = readdirSync(folder);
	} catch (error) {
		if (isMissingFile(error)) return [];

		throw error;
	}

	return names.flatMap((name) => {
		const fileId = /^(.+)\.json$/.exec(name)?.[1];

		if (!fileId || !isMemberId(fileId)) return [];
		const text = readOptional(join(folder, name));

		return (text === undefined ? undefined : readRecord(text, fileId)) ?? [];
	});
}

/** What this sender's names last resolved to: name → member id. */
export function readLastNamed(directory: string, senderId: string): Map<string, string> {
	assertMemberId(senderId);
	const text = readOptional(join(directory, NAMES_FOLDER, `${senderId}.json`));
	const named = new Map<string, string>();

	if (text === undefined) return named;
	let value;

	try {
		value = parseJson(text);
	} catch (error) {
		// A torn file cannot happen (rename); a hand-edited one forgets the names instead of blocking every send.
		if (error instanceof SyntaxError) return named;

		throw error;
	}

	if (!isJsonObject(value)) return named;

	for (const [name, id] of Object.entries(value)) {
		const memberId = readJsonString(id);

		if (memberId !== undefined) named.set(name, memberId);
	}

	return named;
}

export function writeLastNamed(directory: string, senderId: string, named: ReadonlyMap<string, string>): void {
	assertMemberId(senderId);
	writeWhole(join(directory, NAMES_FOLDER), `${senderId}.json`, Object.fromEntries(named));
}

/**
 * Append one metadata line. Each line is one small `O_APPEND` write, so lines
 * from several members do not interleave.
 */
export function appendMessageLog(directory: string, entry: MessageLogEntry): void {
	ensureFolder(directory);
	appendFileSync(join(directory, LOG_FILE), `${JSON.stringify(entry)}\n`, { mode: FILE_MODE });
}

function readVerdict(value: string | undefined): MessageLogEntry["verdict"] | undefined {
	return value === "accepted" ||
		value === "queued" ||
		value === "dropped" ||
		value === "declined" ||
		value === "refused"
		? value
		: undefined;
}

function readLogLine(line: string): MessageLogEntry | undefined {
	let value;

	try {
		value = parseJson(line);
	} catch (error) {
		// A process killed mid-write can leave one torn line; the lines around it are whole.
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}

	if (!isJsonObject(value)) return undefined;
	const time = readJsonNumber(value.time);
	const sender = readJsonString(value.sender);
	const receiver = readJsonString(value.receiver);
	const kind = readJsonString(value.kind);
	const bytes = readJsonNumber(value.bytes);
	const verdict = readVerdict(readJsonString(value.verdict));

	if (time === undefined || !sender || !receiver || !kind || bytes === undefined || !verdict) return undefined;

	const entry: MessageLogEntry = { time, sender, receiver, id: readJsonString(value.id), kind, bytes, verdict };
	const detail = readJsonString(value.detail);

	if (detail !== undefined) entry.detail = detail;

	return entry;
}

/** The metadata log, oldest first, for replay; a line this version cannot read is skipped. */
export function readMessageLog(directory: string): MessageLogEntry[] {
	const text = readOptional(join(directory, LOG_FILE)) ?? "";

	return text
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => readLogLine(line) ?? []);
}
