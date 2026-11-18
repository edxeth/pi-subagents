import { mkdir, readdir, readFile, rename, rm, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ChildWorktreeError } from "./errors.ts";
import { isProcessProvenGone, type ProcessIdentity } from "./liveness.ts";
import {
	assertAbsolute,
	CHILD_FILE,
	type ClaimFolderContents,
	type ClaimFolderReader,
	decodeJson,
	describeSchemaError,
	EXISTING_ENTRY_SCHEMA,
	inspectClaimFolder,
	isOwnedClaimFolder,
	isOwnedRecordsFile,
	MANUAL_REMEDY,
	MISSING_ENTRY_SCHEMA,
	NONCE_SOURCE,
	newNonce,
	pathExists,
	RECORD_FILE,
	replaceFile,
	TEMPORARY_SUFFIX,
} from "./record-files.ts";
import { enterTakeover, findLeftoverTakeover, leftoverTakeover, TAKEOVER_DIR, TAKER_FILE } from "./takeover-marker.ts";

export type { ProcessIdentity };

export type WorktreeOwner =
	| { kind: "session"; sessionFile: string }
	| { kind: "vf-run"; runId: string; runDir: string };

export type WorktreeLifecycleState = "launching" | "running" | "restarting" | "stopping" | "stopped" | "captured";

export interface WorktreeRecord {
	childSessionId: string;
	childId: string;
	agent: string;
	branch: string;
	snapshotCommit: string;
	lastCaptureCommit: string | null;
	parentRoot: string;
	relativeCwd: string;
	worktreePath: string;
	owner: WorktreeOwner;
	state: WorktreeLifecycleState;
}

export interface Claimant {
	pid: number;
	pgid: number;
	sessionId: string;
}

export interface ClaimOwner extends Claimant {
	nonce: string;
}

export interface Claim {
	folder: string;
	owner: ClaimOwner;
	release(): Promise<void>;
}

export interface ClaimOptions {
	isGone?: (owner: ClaimOwner) => Promise<boolean>;
	claimFolderReader?: ClaimFolderReader;
}

const RECORDS_NAMESPACE = "pi-subagents";

export const CLAIM_DIR = "claim";

export const OWNER_FILE = "owner.json";

const STALE_PREFIX = "stale.";

const RELEASED_PREFIX = "released.";

const MAX_CLAIM_ROUNDS = 5;

const CHILD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const NON_EMPTY_STRING = Type.String({ minLength: 1 });

const PROCESS_NUMBER = Type.Integer({ minimum: 1 });

const IDENTITY_SCHEMA = Type.Object({ pid: PROCESS_NUMBER, pgid: PROCESS_NUMBER });

const CLAIM_OWNER_SCHEMA = Type.Object({
	pid: PROCESS_NUMBER,
	pgid: PROCESS_NUMBER,
	sessionId: NON_EMPTY_STRING,
	nonce: Type.String({ pattern: `^${NONCE_SOURCE}$` }),
});

const RECORD_SCHEMA = Type.Object({
	childSessionId: NON_EMPTY_STRING,
	childId: NON_EMPTY_STRING,
	agent: NON_EMPTY_STRING,
	branch: NON_EMPTY_STRING,
	snapshotCommit: NON_EMPTY_STRING,
	lastCaptureCommit: Type.Union([NON_EMPTY_STRING, Type.Null()]),
	parentRoot: NON_EMPTY_STRING,
	relativeCwd: Type.String(),
	worktreePath: NON_EMPTY_STRING,
	owner: Type.Union([
		Type.Object({ kind: Type.Literal("session"), sessionFile: NON_EMPTY_STRING }),
		Type.Object({ kind: Type.Literal("vf-run"), runId: NON_EMPTY_STRING, runDir: NON_EMPTY_STRING }),
	]),
	state: Type.Union([
		Type.Literal("launching"),
		Type.Literal("running"),
		Type.Literal("restarting"),
		Type.Literal("stopping"),
		Type.Literal("stopped"),
		Type.Literal("captured"),
	]),
});

function assertProcessIdentity(identity: ProcessIdentity, what: string) {
	if (!Value.Check(IDENTITY_SCHEMA, identity)) {
		throw new Error(`${what} needs a positive integer PID and process group, got ${JSON.stringify(identity)}`);
	}
}

export function recordsNamespace(commonDir: string) {
	assertAbsolute(commonDir, "the Git common dir");

	return join(commonDir, RECORDS_NAMESPACE);
}

export function recordsFolder(commonDir: string, childId: string) {
	const namespace = recordsNamespace(commonDir);

	if (!CHILD_ID_PATTERN.test(childId)) {
		throw new Error(`a child id must be one plain path segment of letters, digits, ".", "_", or "-", got "${childId}"`);
	}

	return join(namespace, childId);
}

function malformed(file: string, reason: string) {
	return new ChildWorktreeError("malformed-record", `the worktree record file ${file} cannot be used: ${reason}`);
}

export async function writeRecord(folder: string, record: WorktreeRecord) {
	assertAbsolute(folder, "the records folder");

	if (!Value.Check(RECORD_SCHEMA, record)) {
		throw new Error(
			`refusing to write an invalid worktree record to ${folder}: ${describeSchemaError(Value.Errors(RECORD_SCHEMA, record)[0])}`,
		);
	}

	await mkdir(folder, { recursive: true });
	await replaceFile(join(folder, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
}

export async function removeRecord(folder: string) {
	assertAbsolute(folder, "the records folder");
	await unlink(join(folder, RECORD_FILE));
}

export async function readRecord(folder: string) {
	const file = join(folder, RECORD_FILE);
	let text: string;

	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		throw malformed(file, Value.Check(MISSING_ENTRY_SCHEMA, error) ? "it does not exist" : String(error));
	}

	const record: WorktreeRecord = decodeJson(text, RECORD_SCHEMA, (reason) => malformed(file, reason));

	return record;
}

export async function writeChildIdentity(folder: string, identity: ProcessIdentity) {
	assertAbsolute(folder, "the records folder");
	assertProcessIdentity(identity, "a child identity");
	await replaceFile(join(folder, CHILD_FILE), `${JSON.stringify({ pid: identity.pid, pgid: identity.pgid })}\n`);
}

export async function removeChildIdentity(folder: string) {
	assertAbsolute(folder, "the records folder");
	await rm(join(folder, CHILD_FILE), { force: true });
}

export async function readChildIdentity(folder: string) {
	const file = join(folder, CHILD_FILE);
	let text: string;

	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return null;

		throw malformed(file, String(error));
	}

	const identity = decodeJson(text, IDENTITY_SCHEMA, (reason) => malformed(file, reason));

	return { pid: identity.pid, pgid: identity.pgid } satisfies ProcessIdentity;
}

async function removeOwnedFolder(path: string, file: string = OWNER_FILE) {
	const { owned, foreign } = await inspectClaimFolder(path, file);

	if (foreign.length > 0) {
		const named = JSON.stringify(foreign.map((name) => join(path, name)));

		throw new ChildWorktreeError(
			"claim-unreadable",
			`refusing to remove ${path}: ${named} is not what pi-subagents wrote (a symlink, another kind of entry, or a foreign file); delete it ${MANUAL_REMEDY}`,
		);
	}

	for (const name of owned) {
		// oxlint-disable-next-line no-await-in-loop -- one file at a time keeps the first failure deterministic
		await unlink(join(path, name));
	}

	await rmdir(path);
}

function unreadableClaim(claimPath: string, reason: string) {
	return new ChildWorktreeError(
		"claim-unreadable",
		`the claim ${claimPath} cannot be read (${reason}); delete ${claimPath} ${MANUAL_REMEDY}`,
	);
}

function claimHeld(claimPath: string, holder: ClaimOwner) {
	return new ChildWorktreeError(
		"claim-held",
		`the claim ${claimPath} is held by session ${holder.sessionId} (PID ${holder.pid}, process group ${holder.pgid}), which is running or not proven stopped`,
	);
}

export async function readClaimOwner(folder: string, reader?: ClaimFolderReader) {
	const claimPath = join(folder, CLAIM_DIR);
	const ownerPath = join(claimPath, OWNER_FILE);

	if (!(await pathExists(claimPath))) return undefined;

	let contents: ClaimFolderContents;

	try {
		contents = await inspectClaimFolder(claimPath, OWNER_FILE, reader);
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return undefined;

		throw unreadableClaim(claimPath, String(error));
	}

	if (contents.foreign.includes("."))
		throw unreadableClaim(claimPath, "it is not a real folder (a symlink or another kind of entry)");

	if (contents.foreign.includes(OWNER_FILE)) {
		throw unreadableClaim(claimPath, `${OWNER_FILE} is not a regular file (a symlink or another kind of entry)`);
	}

	let text: string;

	try {
		text = await readFile(ownerPath, "utf8");
	} catch (error) {
		if (!Value.Check(MISSING_ENTRY_SCHEMA, error)) throw unreadableClaim(claimPath, String(error));

		if (!(await pathExists(claimPath))) return undefined;

		throw unreadableClaim(claimPath, `${OWNER_FILE} is missing`);
	}

	const owner = decodeJson(text, CLAIM_OWNER_SCHEMA, (reason) =>
		unreadableClaim(claimPath, `${OWNER_FILE}: ${reason}`),
	);

	return { pid: owner.pid, pgid: owner.pgid, sessionId: owner.sessionId, nonce: owner.nonce } satisfies ClaimOwner;
}

async function createClaim(folder: string, owner: ClaimOwner) {
	const claimPath = join(folder, CLAIM_DIR);

	// WARNING: rename() silently replaces an empty claim/ folder; this check keeps one in place to be reported as unreadable.
	if (await pathExists(claimPath)) return false;

	const temporary = join(folder, `${CLAIM_DIR}.${newNonce()}${TEMPORARY_SUFFIX}`);

	await mkdir(temporary);
	await replaceFile(join(temporary, OWNER_FILE), `${JSON.stringify(owner)}\n`);

	try {
		await rename(temporary, claimPath);

		return true;
	} catch (error) {
		await removeOwnedFolder(temporary);

		if (Value.Check(EXISTING_ENTRY_SCHEMA, error)) return false;

		throw error;
	}
}

async function takeOver(
	folder: string,
	owner: ClaimOwner,
	isGone: (holder: ClaimOwner) => Promise<boolean>,
	reader: ClaimFolderReader | undefined,
) {
	const takeoverPath = await enterTakeover(folder, owner);
	let holder: ClaimOwner | undefined;

	try {
		holder = await readClaimOwner(folder, reader);

		if (holder !== undefined && !(await isGone(holder))) throw claimHeld(join(folder, CLAIM_DIR), holder);
	} catch (error) {
		await removeOwnedFolder(takeoverPath, TAKER_FILE);
		throw error;
	}

	if (holder === undefined) {
		await removeOwnedFolder(takeoverPath, TAKER_FILE);

		return false;
	}

	// WARNING: from here a failure must leave takeover/ in place: the claim may be half swapped, and a person must look.
	const stale = join(folder, `${STALE_PREFIX}${holder.nonce}`);

	await rename(join(folder, CLAIM_DIR), stale);
	const taken = await createClaim(folder, owner);

	await removeOwnedFolder(stale);
	await removeOwnedFolder(takeoverPath, TAKER_FILE);

	return taken;
}

export async function releaseClaim(folder: string, owner: ClaimOwner) {
	const claimPath = join(folder, CLAIM_DIR);
	const holder = await readClaimOwner(folder);

	if (holder?.nonce !== owner.nonce) {
		const now = holder ? `it now belongs to session ${holder.sessionId} (PID ${holder.pid})` : "it no longer exists";

		throw new Error(`cannot release the claim ${claimPath} of session ${owner.sessionId}: ${now}`);
	}

	// WARNING: no await between the nonce check above and this rename, so nobody sees a claim without its owner.
	const released = join(folder, `${RELEASED_PREFIX}${owner.nonce}`);

	await rename(claimPath, released);
	await removeOwnedFolder(released);
}

export async function acquireClaim(folder: string, claimant: Claimant, options: ClaimOptions = {}) {
	assertAbsolute(folder, "the records folder");
	assertProcessIdentity(claimant, "a claimant");

	if (claimant.sessionId === "") throw new Error(`a claimant needs a session id, got ${JSON.stringify(claimant)}`);

	const owner: ClaimOwner = {
		pid: claimant.pid,
		pgid: claimant.pgid,
		sessionId: claimant.sessionId,
		nonce: newNonce(),
	};

	const isGone =
		options.isGone ?? ((holder: ClaimOwner) => isProcessProvenGone({ pid: holder.pid, pgid: holder.pgid }));

	let releasing: Promise<void> | undefined;

	const claim: Claim = {
		folder,
		owner,
		release: () => {
			// WARNING: assign before the first await, or a second call validates the old nonce after a new claimant took the slot.
			releasing ??= releaseClaim(folder, owner);

			return releasing;
		},
	};

	await mkdir(folder, { recursive: true });

	for (let round = 0; round < MAX_CLAIM_ROUNDS; round += 1) {
		// oxlint-disable-next-line no-await-in-loop -- each round acts on what the previous one saw
		const takeover = await findLeftoverTakeover(folder);

		if (takeover !== undefined) throw takeover;

		// oxlint-disable-next-line no-await-in-loop
		if (await createClaim(folder, owner)) return claim;

		// oxlint-disable-next-line no-await-in-loop
		const holder = await readClaimOwner(folder, options.claimFolderReader);

		if (holder === undefined) continue;

		// oxlint-disable-next-line no-await-in-loop
		if (!(await isGone(holder))) throw claimHeld(join(folder, CLAIM_DIR), holder);

		// oxlint-disable-next-line no-await-in-loop
		if (await takeOver(folder, owner, isGone, options.claimFolderReader)) return claim;
	}

	throw new ChildWorktreeError(
		"claim-held",
		`the claim ${join(folder, CLAIM_DIR)} changed hands ${MAX_CLAIM_ROUNDS} times while session ${claimant.sessionId} tried to take it`,
	);
}

async function listForeignEntries(folder: string, entries: readonly string[]) {
	const foreign: string[] = [];

	for (const name of entries) {
		if (name === CLAIM_DIR || isOwnedClaimFolder(name)) {
			// oxlint-disable-next-line no-await-in-loop -- the list keeps the order of the entries
			const contents = await inspectClaimFolder(join(folder, name), OWNER_FILE);

			foreign.push(...contents.foreign.map((inner) => join(name, inner)));
		} else if (!isOwnedRecordsFile(name)) {
			foreign.push(name);
		}
	}

	return foreign;
}

export async function removeRecordsFolder(folder: string) {
	assertAbsolute(folder, "the records folder");

	const entries = await readdir(folder);

	if (entries.includes(TAKEOVER_DIR)) throw leftoverTakeover(join(folder, TAKEOVER_DIR));

	const foreign = await listForeignEntries(folder, entries);

	if (foreign.length > 0) {
		throw new Error(
			`refusing to remove the records folder ${folder}: it holds ${JSON.stringify(foreign)}, which pi-subagents did not write`,
		);
	}

	for (const name of entries) {
		const path = join(folder, name);

		// oxlint-disable-next-line no-await-in-loop -- one entry at a time keeps the order of deletions, and the first failure, deterministic
		if (isOwnedRecordsFile(name)) await unlink(path);

		// oxlint-disable-next-line no-await-in-loop
		if (isOwnedClaimFolder(name)) await removeOwnedFolder(path);
	}

	if (entries.includes(CLAIM_DIR)) {
		const released = join(folder, `${RELEASED_PREFIX}${newNonce()}`);

		await rename(join(folder, CLAIM_DIR), released);
		await removeOwnedFolder(released);
	}

	await rmdir(folder);
}
