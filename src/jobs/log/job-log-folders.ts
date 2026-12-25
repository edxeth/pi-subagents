import { hasErrorCode } from "../../error-code.ts";
import { childSessionFile, type JobLogPlace, launchedJobLog } from "../../launch-contract/child-launch-env.ts";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { formatBinaryBytes } from "./background-job-log.ts";
import { CREATOR_HOLDER, type JobLogHolder, ownBirth, publishHolder } from "./job-log-holders.ts";

const PI_JOB_LOG_TEMP_ROOT = "PI_JOB_LOG_TEMP_ROOT";

export const CREATING_PREFIX = ".creating-";

const DELETING_PREFIX = ".deleting-";

export const JOB_LOGS_MAX_BYTES = 256 * 1024 * 1024;

export const GONE_LOG_REASON =
	"job logs live in the temp folder and are removed when their top-level session ends " +
	`(or the oldest first when all job logs pass ${formatBinaryBytes(JOB_LOGS_MAX_BYTES)})`;

const SESSION_FILE_SUFFIX = /\.jsonl$/;

const SHORT_ID_CHARS = 8;

const SUFFIX_BYTES = 3;

const LOG_NAME_BYTES = 8;

const CLAIM_BYTES = 4;

const CLAIMED_NAME = new RegExp(`^(\\d+)-(.+)-${hexDigits(CLAIM_BYTES)}$`);

const SESSION_FOLDER_SUFFIX = new RegExp(`^-${hexDigits(SUFFIX_BYTES)}$`);

const LOG_NAME_SUFFIX = new RegExp(`^-${hexDigits(LOG_NAME_BYTES)}\\.log$`);

const NAME_DRAWS = 8;

const PRIVATE_MODE = 0o700;

const GROUP_OTHER_BITS = 0o077;

interface SessionSlot {
	sessionId: string;
	recordsDir: string;
	folder?: string;
}

interface JobLogSessionState {
	current?: SessionSlot;
}

declare global {
	var piSubagentsJobLogSessionV1: JobLogSessionState | undefined;
}

const state: JobLogSessionState = (globalThis.piSubagentsJobLogSessionV1 ??= {});

export function currentUid() {
	const uid = process.getuid?.();

	if (uid === undefined) throw new Error("job logs: this platform reports no user id (process.getuid)");

	return uid;
}

export function isFolderName(name: string) {
	return name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes(sep);
}

export function subagentJobLogSession(sessionFile: string) {
	const name = basename(sessionFile).replace(SESSION_FILE_SUFFIX, "");

	return isFolderName(name) ? name : undefined;
}

function launchedSessionFolder(env: NodeJS.ProcessEnv) {
	const folder = launchedJobLog(env).folder;

	return folder ? resolve(folder) : undefined;
}

function ownTempRoot(env: NodeJS.ProcessEnv) {
	const override = env[PI_JOB_LOG_TEMP_ROOT]?.trim();

	return override ? resolve(override) : join(tmpdir(), `pi-jobs-${currentUid()}`);
}

export function jobLogTempRoot(env: NodeJS.ProcessEnv = process.env) {
	const launched = launchedSessionFolder(env);

	return launched === undefined ? ownTempRoot(env) : dirname(launched);
}

// WARNING: the temp folder is shared on Linux: never use a name another user planted there, and never follow it.
export function checkPrivateFolder(path: string, what: string) {
	const stats = lstatSync(path);
	const uid = currentUid();

	if (stats.isSymbolicLink()) throw new Error(`${what} ${path} is a symbolic link, not a folder; remove it`);

	if (!stats.isDirectory()) throw new Error(`${what} ${path} is not a folder; remove it`);

	if (stats.uid !== uid) {
		throw new Error(`${what} ${path} belongs to user ${stats.uid}, not to this user (${uid}); remove it`);
	}

	if ((stats.mode & GROUP_OTHER_BITS) !== 0) {
		const mode = (stats.mode & 0o777).toString(8);

		throw new Error(`${what} ${path} is open to other users (mode ${mode}, not 700); remove it`);
	}
}

function makePrivateFolder(path: string, what: string) {
	try {
		mkdirSync(path, { mode: PRIVATE_MODE });
	} catch (error) {
		if (!hasErrorCode(error, "EEXIST")) throw error;
	}

	checkPrivateFolder(path, what);
}

function hexDigits(bytes: number) {
	return `[0-9a-f]{${bytes * 2}}`;
}

export function shortSessionName(sessionId: string) {
	const short = sessionId.slice(0, SHORT_ID_CHARS).replace(/[^A-Za-z0-9_-]/g, "_");

	return short === "" ? "session" : short;
}

function randomHex(bytes: number) {
	return randomBytes(bytes).toString("hex");
}

// WARNING: 64 random bits make a log name that is never reused, so a prune that looked at a name never removes a later job's log.
export function jobLogFileName(id: string) {
	return `${id}-${randomHex(LOG_NAME_BYTES)}.log`;
}

export function jobLogNameForm(id: string) {
	return `${id}-<${LOG_NAME_BYTES * 2} hex digits>.log`;
}

export function isJobLogFileName(name: string, id: string) {
	return name === `${id}.log` || (name.startsWith(id) && LOG_NAME_SUFFIX.test(name.slice(id.length)));
}

function sessionFolderName(sessionId: string) {
	return `${shortSessionName(sessionId)}-${randomHex(SUFFIX_BYTES)}`;
}

export function isSessionFolderName(name: string, sessionId: string) {
	const short = shortSessionName(sessionId);

	return name.startsWith(short) && SESSION_FOLDER_SUFFIX.test(name.slice(short.length));
}

// WARNING: `.deleting-<claimer pid>-<folder>-<8 hex>`: a sweep leaves the claim of a claimer that still runs alone.
export function claimedFolderName(folder: string, claimer: number) {
	return `${DELETING_PREFIX}${claimer}-${basename(folder)}-${randomHex(CLAIM_BYTES)}`;
}

export type RootFolderName =
	| { kind: "creating"; pid: number | undefined }
	| { kind: "deleting"; claimer: number | undefined; original: string | undefined }
	| { kind: "session" };

function readPid(digits: string | undefined) {
	const pid = Number(digits);

	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

export function readRootFolderName(name: string) {
	if (name.startsWith(CREATING_PREFIX)) {
		const pid = readPid(/^(\d+)-/.exec(name.slice(CREATING_PREFIX.length))?.[1]);

		return { kind: "creating", pid } satisfies RootFolderName;
	}

	if (!name.startsWith(DELETING_PREFIX)) return { kind: "session" } satisfies RootFolderName;
	const claim = CLAIMED_NAME.exec(name.slice(DELETING_PREFIX.length));
	const original = claim?.[2];

	return {
		kind: "deleting",
		claimer: readPid(claim?.[1]),
		original: original !== undefined && isFolderName(original) && !original.startsWith(".") ? original : undefined,
	} satisfies RootFolderName;
}

// WARNING: published by rename with its creator's holder inside; a `.creating-<pid>-` folder of a gone pid is a crashed creation.
export function createSessionFolder(root: string, sessionId: string, creator: JobLogHolder) {
	const creating = join(root, `${CREATING_PREFIX}${creator.starter.pid}-${randomHex(SUFFIX_BYTES)}`);

	mkdirSync(creating, { mode: PRIVATE_MODE });

	try {
		checkPrivateFolder(creating, "the session's job log folder");
		publishHolder(join(creating, CREATOR_HOLDER), creator);

		for (let draw = 0; draw < NAME_DRAWS; draw++) {
			const folder = join(root, sessionFolderName(sessionId));

			try {
				renameSync(creating, folder);

				return folder;
			} catch (error) {
				if (!hasErrorCode(error, "EEXIST", "ENOTEMPTY")) throw error;
			}
		}
	} catch (error) {
		rmSync(creating, { recursive: true, force: true });

		throw error;
	}

	rmSync(creating, { recursive: true, force: true });

	throw new Error(`job logs: no free folder name for session ${sessionId} after ${NAME_DRAWS} draws in ${root}`);
}

function stillThere(folder: string) {
	try {
		checkPrivateFolder(folder, "the session's job log folder");

		return true;
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return false;

		throw error;
	}
}

export function noteJobLogSession(sessionId: string, recordsDir: string) {
	const slot: SessionSlot = state.current?.sessionId === sessionId ? state.current : { sessionId, recordsDir };

	state.current = slot;

	return slot;
}

export function currentSessionJobLogFolder() {
	return state.current?.folder;
}

export function ensureSessionJobLogFolder(sessionId: string, recordsDir: string, env: NodeJS.ProcessEnv = process.env) {
	const current = noteJobLogSession(sessionId, recordsDir);
	const root = ownTempRoot(env);

	if (current.folder !== undefined && dirname(current.folder) === root && stillThere(current.folder)) {
		return current.folder;
	}

	makePrivateFolder(root, "the job log root");
	const folder = createSessionFolder(root, sessionId, { version: 1, starter: ownBirth(), recordsDir });

	current.folder = folder;

	return folder;
}

export function forgetSessionJobLogFolder() {
	const folder = state.current?.folder;

	state.current = undefined;

	return folder;
}

export function launchJobLog(env: NodeJS.ProcessEnv = process.env) {
	const inherited = launchedJobLog(env).error;

	if (inherited !== undefined) return { folder: "", error: inherited } satisfies JobLogPlace;
	const current = state.current;

	// WARNING: a launch never fails on the job log folder: the child's own job start fails with this reason.
	try {
		const launched = usableLaunchedFolder(env);

		if (launched !== undefined) return { folder: launched, error: "" } satisfies JobLogPlace;

		if (current === undefined) return { folder: "", error: "" } satisfies JobLogPlace;

		return {
			folder: ensureSessionJobLogFolder(current.sessionId, current.recordsDir, env),
			error: "",
		} satisfies JobLogPlace;
	} catch (error) {
		if (!(error instanceof Error)) throw error;

		return { folder: "", error: error.message } satisfies JobLogPlace;
	}
}

function launchedFolderThere(launched: string) {
	try {
		checkPrivateFolder(dirname(launched), "the job log root");
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return false;

		throw error;
	}

	return stillThere(launched);
}

// WARNING: the top-level session can end and remove its folder: a subagent that outlives it keeps, and forwards, a folder of its own.
function usableLaunchedFolder(env: NodeJS.ProcessEnv) {
	const launched = launchedSessionFolder(env);

	return launched !== undefined && state.current?.folder === undefined && launchedFolderThere(launched)
		? launched
		: undefined;
}

export function jobLogFolderForJobs(sessionId: string, recordsDir: string, env: NodeJS.ProcessEnv = process.env) {
	const launchFailure = launchedJobLog(env).error;

	if (launchFailure !== undefined) {
		throw new Error(`the parent session could not prepare the job log folder for this subagent: ${launchFailure}`);
	}

	const launched = usableLaunchedFolder(env);

	if (launched === undefined) return ensureSessionJobLogFolder(sessionId, recordsDir, env);

	const sessionFile = childSessionFile(env);
	const fromFile = sessionFile ? subagentJobLogSession(sessionFile) : undefined;
	const name = fromFile ?? (isFolderName(sessionId) ? sessionId : shortSessionName(sessionId));
	const folder = join(launched, name);

	try {
		makePrivateFolder(folder, "this subagent's job log folder");
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) throw error;

		return ensureSessionJobLogFolder(sessionId, recordsDir, env);
	}

	return folder;
}

// WARNING: the folder can be claimed for removal between its choice and the job's first file: a start that finds it gone chooses again, once.
export function startInJobLogFolder<T>(
	sessionId: string,
	recordsDir: string,
	start: (folder: string) => T,
	env: NodeJS.ProcessEnv = process.env,
) {
	const first = jobLogFolderForJobs(sessionId, recordsDir, env);

	try {
		return start(first);
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT") || lstatSync(first, { throwIfNoEntry: false }) !== undefined) throw error;
	}

	return start(jobLogFolderForJobs(sessionId, recordsDir, env));
}

export function jobLogDisplayPath(path: string, env: NodeJS.ProcessEnv = process.env) {
	const root = jobLogTempRoot(env);

	return path.startsWith(`${root}${sep}`) ? path.slice(root.length + 1) : path;
}
