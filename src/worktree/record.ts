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
	decodeJson,
	describeSchemaError,
	EXISTING_ENTRY_SCHEMA,
	inspectClaimFolder,
	isOwnedClaimFolder,
	isOwnedRecordsFile,
	MISSING_ENTRY_SCHEMA,
	NONCE_SOURCE,
	newNonce,
	pathExists,
	RECORD_FILE,
	replaceFile,
	TEMPORARY_SUFFIX,
} from "./record-files.ts";

/**
 * The per-child records folder `<git common dir>/pi-subagents/<child id>/`
 * (plan decision 6). Every checkout of the repository finds it, it exists
 * before the worktree and after its removal, and Git never captures it.
 *
 * - `record.json`: written only by the owning session.
 * - `child.json`: written only by the child: its PID and process group.
 * - `claim/owner.json`: the one exclusive claim. It is created complete (a
 *   temporary folder renamed into place), so no claim is ever seen without
 *   an owner, and it is taken over only under the exclusive `takeover/`.
 *
 * Every file is replaced by a rename, so a reader sees the old or the new
 * content, never a part. No Pi imports: the detached verifier supervisor
 * loads this module.
 */

export type { ProcessIdentity };

export type WorktreeOwner =
	| { kind: "session"; sessionFile: string }
	| { kind: "vf-run"; runId: string; runDir: string };

export type WorktreeLifecycleState = "launching" | "running" | "restarting" | "stopping" | "stopped" | "captured";

export interface WorktreeRecord {
	childSessionId: string;
	childId: string;
	agent: string;
	/** The child branch. */
	branch: string;
	/** The launch snapshot commit. */
	snapshotCommit: string;
	/** The last capture commit on the child branch; null before the first capture. */
	lastCaptureCommit: string | null;
	/** Top-level folder of the parent checkout. */
	parentRoot: string;
	/** The child's cwd below the worktree's top level; empty at the top level. */
	relativeCwd: string;
	worktreePath: string;
	owner: WorktreeOwner;
	state: WorktreeLifecycleState;
}

/** Who takes a claim: its process identity and session. */
export interface Claimant {
	pid: number;
	pgid: number;
	sessionId: string;
}

/** The content of `claim/owner.json`: the claimant plus a random nonce that tells two claims of one process apart. */
export interface ClaimOwner extends Claimant {
	nonce: string;
}

export interface Claim {
	/** The records folder this claim guards. */
	folder: string;
	owner: ClaimOwner;
	/** Give the claim up. One-shot: later calls return the first call's promise. Fails when the claim is no longer this one. */
	release(): Promise<void>;
}

export interface ClaimOptions {
	/** Whether a holder is proven gone. Default: `isProcessProvenGone` on its PID and process group. */
	isGone?: (owner: ClaimOwner) => Promise<boolean>;
}

const RECORDS_NAMESPACE = "pi-subagents";

export const CLAIM_DIR = "claim";

export const OWNER_FILE = "owner.json";

const TAKEOVER_DIR = "takeover";

const TAKER_FILE = "taker.json";

/** `stale.<nonce>`: a claim moved aside during a takeover; `released.<nonce>`: a claim moved aside while it is released. */
const STALE_PREFIX = "stale.";

const RELEASED_PREFIX = "released.";

/**
 * Rounds of "create, else judge the holder" before giving up. A round repeats
 * only when the claim changed hands while it was judged.
 */
const MAX_CLAIM_ROUNDS = 5;

/** One plain path segment: no separator, and not `.` or `..`. */
const CHILD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const MANUAL_REMEDY = "only when no Pi session uses this repository";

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

function assertProcessIdentity(identity: ProcessIdentity, what: string): void {
	if (!Value.Check(IDENTITY_SCHEMA, identity)) {
		throw new Error(`${what} needs a positive integer PID and process group, got ${JSON.stringify(identity)}`);
	}
}

/** `<commonDir>/pi-subagents`, the folder that holds every child's records folder. `commonDir` must be absolute. */
export function recordsNamespace(commonDir: string): string {
	assertAbsolute(commonDir, "the Git common dir");

	return join(commonDir, RECORDS_NAMESPACE);
}

/** `<commonDir>/pi-subagents/<childId>`. `commonDir` must be absolute, as `describeCheckout` returns it. */
export function recordsFolder(commonDir: string, childId: string): string {
	const namespace = recordsNamespace(commonDir);

	if (!CHILD_ID_PATTERN.test(childId)) {
		throw new Error(`a child id must be one plain path segment of letters, digits, ".", "_", or "-", got "${childId}"`);
	}

	return join(namespace, childId);
}

function malformed(file: string, reason: string): ChildWorktreeError {
	return new ChildWorktreeError("malformed-record", `the worktree record file ${file} cannot be used: ${reason}`);
}

/** Write `record.json`, creating the records folder when needed. Only the owning session calls this. */
export async function writeRecord(folder: string, record: WorktreeRecord): Promise<void> {
	assertAbsolute(folder, "the records folder");

	if (!Value.Check(RECORD_SCHEMA, record)) {
		throw new Error(
			`refusing to write an invalid worktree record to ${folder}: ${describeSchemaError(Value.Errors(RECORD_SCHEMA, record)[0])}`,
		);
	}

	await mkdir(folder, { recursive: true });
	await replaceFile(join(folder, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
}

/** Delete `record.json` of a child that never ran, when its creation is rolled back. Only the owning session calls this. */
export async function removeRecord(folder: string): Promise<void> {
	assertAbsolute(folder, "the records folder");
	await unlink(join(folder, RECORD_FILE));
}

/** Read `record.json`. Fails closed with `malformed-record` naming the file when it is missing, unreadable, or malformed. */
export async function readRecord(folder: string): Promise<WorktreeRecord> {
	const file = join(folder, RECORD_FILE);
	let text: string;

	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		throw malformed(file, Value.Check(MISSING_ENTRY_SCHEMA, error) ? "it does not exist" : String(error));
	}

	return decodeJson(text, RECORD_SCHEMA, (reason) => malformed(file, reason));
}

/**
 * Write `child.json`, replacing an earlier identity: the child on `session_start`, or a resume's claim holder writing
 * back the exact identity it proved stopped when the start provably did not happen. Never creates the records
 * folder, so no caller can bring back a folder that was removed.
 */
export async function writeChildIdentity(folder: string, identity: ProcessIdentity): Promise<void> {
	assertAbsolute(folder, "the records folder");
	assertProcessIdentity(identity, "a child identity");
	await replaceFile(join(folder, CHILD_FILE), `${JSON.stringify({ pid: identity.pid, pgid: identity.pgid })}\n`);
}

/**
 * Remove a stale `child.json` (a missing one is fine; `rm` without `recursive` removes one file) before the claim
 * holder starts a child. A folder without one is not proven stopped (decision 7) until the new child writes it. The
 * holder writes an identity only to put back the one it proved stopped, when the start provably did not happen.
 */
export async function removeChildIdentity(folder: string): Promise<void> {
	assertAbsolute(folder, "the records folder");
	await rm(join(folder, CHILD_FILE), { force: true });
}

/** Read `child.json`: null when the child has not written it; `malformed-record` when it cannot be used. */
export async function readChildIdentity(folder: string): Promise<ProcessIdentity | null> {
	const file = join(folder, CHILD_FILE);
	let text: string;

	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return null;

		throw malformed(file, String(error));
	}

	const identity = decodeJson(text, IDENTITY_SCHEMA, (reason) => malformed(file, reason));

	return { pid: identity.pid, pgid: identity.pgid };
}

/**
 * Remove a claim-like folder this module created: its `owner.json` (or
 * `taker.json`) and that file's temporary copies, then the folder. Never
 * recursive. A folder that is not a real folder, or holds anything else, is
 * refused before anything is deleted.
 */
async function removeOwnedFolder(path: string, file: string = OWNER_FILE): Promise<void> {
	const { owned, foreign } = await inspectClaimFolder(path, file);

	if (foreign.length > 0) {
		const named = JSON.stringify(foreign.map((name) => join(path, name)));

		throw new ChildWorktreeError(
			"claim-unreadable",
			`refusing to remove ${path}: ${named} is not what pi-subagents wrote (a symlink, another kind of entry, or a foreign file); delete it ${MANUAL_REMEDY}`,
		);
	}

	for (const name of owned) {
		// One file at a time keeps the first failure deterministic.
		// oxlint-disable-next-line no-await-in-loop
		await unlink(join(path, name));
	}

	await rmdir(path);
}

function unreadableClaim(claimPath: string, reason: string): ChildWorktreeError {
	return new ChildWorktreeError(
		"claim-unreadable",
		`the claim ${claimPath} cannot be read (${reason}); delete ${claimPath} ${MANUAL_REMEDY}`,
	);
}

function leftoverTakeover(takeoverPath: string): ChildWorktreeError {
	return new ChildWorktreeError(
		"claim-unreadable",
		`${takeoverPath} exists: another session is taking over this claim, or a takeover was interrupted; it is never removed automatically, delete ${takeoverPath} ${MANUAL_REMEDY}`,
	);
}

/**
 * The `claim-unreadable` error for a leftover `takeover/` folder in `folder`,
 * or undefined when there is none. Such a folder is never removed
 * automatically; the message names it and says when to delete it.
 */
export async function findLeftoverTakeover(folder: string): Promise<ChildWorktreeError | undefined> {
	const takeoverPath = join(folder, TAKEOVER_DIR);

	return (await pathExists(takeoverPath)) ? leftoverTakeover(takeoverPath) : undefined;
}

function claimHeld(claimPath: string, holder: ClaimOwner): ChildWorktreeError {
	return new ChildWorktreeError(
		"claim-held",
		`the claim ${claimPath} is held by session ${holder.sessionId} (PID ${holder.pid}, process group ${holder.pgid}), which is running or not proven stopped`,
	);
}

/**
 * The holder of the claim, or undefined when no claim exists or it vanished
 * while it was read (released or moved aside): the caller then looks again.
 * A claim that stays without a readable, valid `owner.json`, or that is a
 * link, fails with `claim-unreadable`: claims are created complete, so that
 * is never a claim being written.
 */
export async function readClaimOwner(folder: string): Promise<ClaimOwner | undefined> {
	const claimPath = join(folder, CLAIM_DIR);
	const ownerPath = join(claimPath, OWNER_FILE);

	if (!(await pathExists(claimPath))) return undefined;

	let contents: ClaimFolderContents;

	try {
		// Never judge, move, or release a claim through a link: only a real folder with a regular owner file is a claim.
		contents = await inspectClaimFolder(claimPath, OWNER_FILE);
	} catch (error) {
		// The claim, or an entry in it, vanished between the existence check and the inspection.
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

		// The claim was released (or moved aside) between the failed create and this read.
		if (!(await pathExists(claimPath))) return undefined;

		throw unreadableClaim(claimPath, `${OWNER_FILE} is missing`);
	}

	const owner = decodeJson(text, CLAIM_OWNER_SCHEMA, (reason) =>
		unreadableClaim(claimPath, `${OWNER_FILE}: ${reason}`),
	);

	return { pid: owner.pid, pgid: owner.pgid, sessionId: owner.sessionId, nonce: owner.nonce };
}

/**
 * Create `claim/` complete: a temporary folder holding `owner.json`,
 * renamed into place. False when a claim exists. The existence check before
 * the rename keeps an empty `claim/` folder, which a rename would silently
 * replace, in place to be reported as unreadable.
 */
async function createClaim(folder: string, owner: ClaimOwner): Promise<boolean> {
	const claimPath = join(folder, CLAIM_DIR);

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

/** Enter the exclusive `takeover/` folder. An existing one is reported, never removed. */
async function enterTakeover(folder: string, taker: ClaimOwner): Promise<string> {
	const takeoverPath = join(folder, TAKEOVER_DIR);

	try {
		await mkdir(takeoverPath);
	} catch (error) {
		if (Value.Check(EXISTING_ENTRY_SCHEMA, error)) throw leftoverTakeover(takeoverPath);

		throw error;
	}

	await replaceFile(join(takeoverPath, TAKER_FILE), `${JSON.stringify({ pid: taker.pid, pgid: taker.pgid })}\n`);

	return takeoverPath;
}

/**
 * Take over a claim whose holder was judged gone (plan decision 6). Under
 * `takeover/`, no other taker can move the claim; the claim can still be
 * released, or created anew once its slot is empty. True when this claimant
 * now holds the claim; false when the claim changed meanwhile and must be
 * looked at again.
 */
async function takeOver(
	folder: string,
	owner: ClaimOwner,
	isGone: (holder: ClaimOwner) => Promise<boolean>,
): Promise<boolean> {
	const takeoverPath = await enterTakeover(folder, owner);
	let holder: ClaimOwner | undefined;

	try {
		// Re-validate: another taker may have replaced the claim since it was judged.
		holder = await readClaimOwner(folder);

		if (holder !== undefined && !(await isGone(holder))) throw claimHeld(join(folder, CLAIM_DIR), holder);
	} catch (error) {
		await removeOwnedFolder(takeoverPath, TAKER_FILE);
		throw error;
	}

	if (holder === undefined) {
		await removeOwnedFolder(takeoverPath, TAKER_FILE);

		return false;
	}

	// From here a failure leaves takeover/ in place: the claim may be half swapped, and a person must look.
	const stale = join(folder, `${STALE_PREFIX}${holder.nonce}`);

	await rename(join(folder, CLAIM_DIR), stale);
	// A plain claimant may fill the empty slot first; then this taker lost, and the next round judges the new holder.
	const taken = await createClaim(folder, owner);

	await removeOwnedFolder(stale);
	await removeOwnedFolder(takeoverPath, TAKER_FILE);

	return taken;
}

export async function releaseClaim(folder: string, owner: ClaimOwner): Promise<void> {
	const claimPath = join(folder, CLAIM_DIR);
	const holder = await readClaimOwner(folder);

	if (holder?.nonce !== owner.nonce) {
		const now = holder ? `it now belongs to session ${holder.sessionId} (PID ${holder.pid})` : "it no longer exists";

		throw new Error(`cannot release the claim ${claimPath} of session ${owner.sessionId}: ${now}`);
	}

	// No await between the check above and this rename. Move the claim aside in one step, so nobody sees a claim without its owner.
	const released = join(folder, `${RELEASED_PREFIX}${owner.nonce}`);

	await rename(claimPath, released);
	await removeOwnedFolder(released);
}

/**
 * Take the exclusive claim of a records folder, creating the folder when
 * needed. A claim whose holder is proven gone is taken over under
 * `takeover/`. Fails with `claim-held` when the holder runs or is not
 * proven stopped, and with `claim-unreadable` for a claim without a valid
 * `owner.json` or a leftover `takeover/` folder.
 */
export async function acquireClaim(folder: string, claimant: Claimant, options: ClaimOptions = {}): Promise<Claim> {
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
			// Set before the first await, so a second call can never validate the old nonce again after a new claimant took the slot.
			releasing ??= releaseClaim(folder, owner);

			return releasing;
		},
	};

	await mkdir(folder, { recursive: true });

	for (let round = 0; round < MAX_CLAIM_ROUNDS; round += 1) {
		// Rounds are sequential on purpose: each one acts on what the previous one saw.
		// oxlint-disable-next-line no-await-in-loop
		if (await createClaim(folder, owner)) return claim;

		// oxlint-disable-next-line no-await-in-loop
		const holder = await readClaimOwner(folder);

		if (holder === undefined) continue;

		// oxlint-disable-next-line no-await-in-loop
		if (!(await isGone(holder))) throw claimHeld(join(folder, CLAIM_DIR), holder);

		// oxlint-disable-next-line no-await-in-loop
		if (await takeOver(folder, owner, isGone)) return claim;
	}

	throw new ChildWorktreeError(
		"claim-held",
		`the claim ${join(folder, CLAIM_DIR)} changed hands ${MAX_CLAIM_ROUNDS} times while session ${claimant.sessionId} tried to take it`,
	);
}

/** Every entry of the records folder that this module did not write, as paths relative to `folder`. */
async function listForeignEntries(folder: string, entries: readonly string[]): Promise<string[]> {
	const foreign: string[] = [];

	for (const name of entries) {
		if (name === CLAIM_DIR || isOwnedClaimFolder(name)) {
			// Sequential on purpose: the list keeps the order of the entries.
			// oxlint-disable-next-line no-await-in-loop
			const contents = await inspectClaimFolder(join(folder, name), OWNER_FILE);

			// `join(name, ".")` is `name`: the entry itself is foreign.
			foreign.push(...contents.foreign.map((inner) => join(name, inner)));
		} else if (!isOwnedRecordsFile(name)) {
			foreign.push(name);
		}
	}

	return foreign;
}

/**
 * Delete the records folder of a child whose worktree is removed and whose
 * child branch no longer exists; the caller has verified both and holds the
 * claim, which this ends. Removes only the files this module writes, one by
 * one, the claim last. A folder that holds anything else, or a `takeover/`
 * folder, is refused before anything is deleted.
 */
export async function removeRecordsFolder(folder: string): Promise<void> {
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

		// One entry at a time keeps the order of deletions, and the first failure, deterministic.
		// oxlint-disable-next-line no-await-in-loop
		if (isOwnedRecordsFile(name)) await unlink(path);

		// oxlint-disable-next-line no-await-in-loop
		if (isOwnedClaimFolder(name)) await removeOwnedFolder(path);
	}

	if (entries.includes(CLAIM_DIR)) {
		const released = join(folder, `${RELEASED_PREFIX}${newNonce()}`);

		await rename(join(folder, CLAIM_DIR), released);
		await removeOwnedFolder(released);
	}

	// Fails when another session wrote into the folder meanwhile; what it wrote stays.
	await rmdir(folder);
}
