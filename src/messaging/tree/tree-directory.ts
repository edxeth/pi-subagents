import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	isJsonObject,
	type JsonObject,
	parseJson,
	readJsonNumber,
	readJsonString,
} from "../../session/session-json.ts";

const FOLDER_MODE = 0o700;

const FILE_MODE = 0o600;

const MEMBERS_FOLDER = "members";

const NAMES_FOLDER = "names";

const LOG_FILE = "log.jsonl";

const RECORD_FORMAT_VERSION = 1;

const MEMBER_ID_HEX_LENGTH = 8;

const MEMBER_ID = /^[0-9a-f]{8}$/;

export const ROOT_MEMBER_ID = "root";

const MEMBER_STATES = ["running", "exited"] as const;

const MESSAGE_VERDICTS = ["accepted", "queued", "dropped", "declined", "refused"] as const;

export interface MemberRecord {
	id: string;
	name: string;
	agent: string | undefined;
	inbox: string;
	parentInbox: string | undefined;
	sessionFile: string | undefined;
	cwd: string;
	messageTo: string;
	messageFrom: string;
	state: (typeof MEMBER_STATES)[number];
	pid: number;
	updatedAt: number;
}

export interface MessageLogEntry {
	time: number;
	sender: string;
	receiver: string;
	id: string | undefined;
	kind: string;
	bytes: number;
	verdict: (typeof MESSAGE_VERDICTS)[number];
	detail?: string;
}

export function memberIdForInbox(inbox: string) {
	return createHash("sha256").update(inbox).digest("hex").slice(0, MEMBER_ID_HEX_LENGTH);
}

function ensureFolder(path: string) {
	mkdirSync(path, { recursive: true, mode: FOLDER_MODE });
}

function writeWhole(folder: string, name: string, value: JsonObject) {
	ensureFolder(folder);
	const temporary = join(folder, `.${name}.${process.pid}.tmp`);

	writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: FILE_MODE });
	renameSync(temporary, join(folder, name));
}

export function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function readOptional(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return undefined;

		throw error;
	}
}

function parseObject(text: string) {
	try {
		const value = parseJson(text);

		return isJsonObject(value) ? value : undefined;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}
}

export function readObjectFile(path: string) {
	const text = readOptional(path);

	return text === undefined ? undefined : parseObject(text);
}

function isMemberId(id: string) {
	return id === ROOT_MEMBER_ID || MEMBER_ID.test(id);
}

function assertMemberId(id: string) {
	if (!isMemberId(id)) throw new Error(`Not a tree member id: ${JSON.stringify(id)}.`);
}

export function writeMemberRecord(directory: string, record: MemberRecord) {
	assertMemberId(record.id);
	writeWhole(join(directory, MEMBERS_FOLDER), `${record.id}.json`, {
		version: RECORD_FORMAT_VERSION,
		...record,
	});
}

function readRecord(path: string, fileId: string) {
	const value = readObjectFile(path);

	if (value?.version !== RECORD_FORMAT_VERSION) return undefined;
	const id = readJsonString(value.id);
	const name = readJsonString(value.name);
	const inbox = readJsonString(value.inbox);
	const cwd = readJsonString(value.cwd);
	const messageTo = readJsonString(value.messageTo);
	const messageFrom = readJsonString(value.messageFrom);
	const state = MEMBER_STATES.find((known) => known === value.state);
	const pid = readJsonNumber(value.pid);
	const updatedAt = readJsonNumber(value.updatedAt);

	if (id !== fileId || !name || !inbox || cwd === undefined || !messageTo || !messageFrom || !state) return undefined;

	if (pid === undefined || updatedAt === undefined) return undefined;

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
	} satisfies MemberRecord | undefined;
}

export function readMemberRecords(directory: string) {
	const folder = join(directory, MEMBERS_FOLDER);
	let names: string[];

	try {
		names = readdirSync(folder);
	} catch (error) {
		if (isMissingFile(error)) return [] satisfies MemberRecord[];

		throw error;
	}

	return names.flatMap((name) => {
		const fileId = /^(.+)\.json$/.exec(name)?.[1];

		return (fileId && isMemberId(fileId) ? readRecord(join(folder, name), fileId) : undefined) ?? [];
	}) satisfies MemberRecord[];
}

export function readLastNamed(directory: string, senderId: string) {
	assertMemberId(senderId);
	const named = new Map<string, string>();

	for (const [name, id] of Object.entries(readObjectFile(join(directory, NAMES_FOLDER, `${senderId}.json`)) ?? {})) {
		const memberId = readJsonString(id);

		if (memberId !== undefined) named.set(name, memberId);
	}

	return named;
}

export function writeLastNamed(directory: string, senderId: string, named: ReadonlyMap<string, string>) {
	assertMemberId(senderId);
	writeWhole(join(directory, NAMES_FOLDER), `${senderId}.json`, Object.fromEntries(named));
}

export function appendMessageLog(directory: string, entry: MessageLogEntry) {
	ensureFolder(directory);
	appendFileSync(join(directory, LOG_FILE), `${JSON.stringify(entry)}\n`, { mode: FILE_MODE });
}

function readLogLine(line: string) {
	const value = parseObject(line);

	if (!value) return undefined;
	const time = readJsonNumber(value.time);
	const sender = readJsonString(value.sender);
	const receiver = readJsonString(value.receiver);
	const kind = readJsonString(value.kind);
	const bytes = readJsonNumber(value.bytes);
	const verdict = MESSAGE_VERDICTS.find((known) => known === value.verdict);

	if (time === undefined || !sender || !receiver || !kind || bytes === undefined || !verdict) return undefined;

	const entry: MessageLogEntry = { time, sender, receiver, id: readJsonString(value.id), kind, bytes, verdict };
	const detail = readJsonString(value.detail);

	if (detail !== undefined) entry.detail = detail;

	return entry satisfies MessageLogEntry | undefined;
}

export function readMessageLog(directory: string) {
	const text = readOptional(join(directory, LOG_FILE)) ?? "";

	return text
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => readLogLine(line) ?? []) satisfies MessageLogEntry[];
}
