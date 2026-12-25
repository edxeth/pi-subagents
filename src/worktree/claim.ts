import type { Stats } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { readOwnProcessGroup } from "../process/process-table.ts";
import { ChildWorktreeError } from "./errors.ts";
import {
	assertProcessIdentity,
	isProcessProvenGone,
	PROCESS_IDENTITY_SCHEMA,
	type ProcessIdentity,
} from "./liveness.ts";
import {
	assertAbsolute,
	CLAIM_DIR,
	decodeJson,
	EXISTING_ENTRY_SCHEMA,
	finishedName,
	MANUAL_REMEDY,
	MISSING_ENTRY_SCHEMA,
	NONCE_SOURCE,
	newNonce,
	pathExists,
	releasedClaimName,
	replaceFile,
	staleClaimName,
	TAKEOVER_DIR,
	temporaryName,
} from "./record-files.ts";

export interface Claimant extends ProcessIdentity {
	sessionId: string;
}

export async function ownClaimant(sessionId: string) {
	return { pid: process.pid, pgid: await readOwnProcessGroup(), sessionId } satisfies Claimant;
}

export interface ClaimOwner extends Claimant {
	nonce: string;
}

export interface Claim {
	folder: string;
	owner: ClaimOwner;
	release(): Promise<void>;
}

interface ClaimFolderReader {
	lstat(path: string): Promise<Stats>;
	readdir(path: string): Promise<string[]>;
}

export interface ClaimOptions {
	createFolder?: boolean;
	takeOverStale?: boolean;
	isGone?: (owner: ClaimOwner) => Promise<boolean>;
	claimFolderReader?: ClaimFolderReader;
}

const OWNER_FILE = "owner.json";

const TAKER_FILE = "taker.json";

const MAX_CLAIM_ROUNDS = 5;

const CLAIMANT_SCHEMA = Type.Object({
	...PROCESS_IDENTITY_SCHEMA.properties,
	sessionId: Type.String({ minLength: 1 }),
});

const CLAIM_OWNER_SCHEMA = Type.Object({
	...CLAIMANT_SCHEMA.properties,
	nonce: Type.String({ pattern: `^${NONCE_SOURCE}$` }),
});

interface OwnedFolderContents {
	owned: string[];
	foreign: string[];
}

const FILE_SYSTEM_READER: ClaimFolderReader = {
	lstat: (path) => lstat(path),
	readdir: (path) => readdir(path),
};

async function inspectOwnedFolder(path: string, file: string, reader = FILE_SYSTEM_READER) {
	if (!(await reader.lstat(path)).isDirectory()) return { owned: [], foreign: ["."] } satisfies OwnedFolderContents;

	const contents: OwnedFolderContents = { owned: [], foreign: [] };

	for (const name of await reader.readdir(path)) {
		// oxlint-disable-next-line no-await-in-loop -- the lists keep the order of the entries
		const ownFile = finishedName(name) === file && (await reader.lstat(join(path, name))).isFile();

		(ownFile ? contents.owned : contents.foreign).push(name);
	}

	return contents;
}

export function inspectClaimFolder(path: string, reader?: ClaimFolderReader) {
	return inspectOwnedFolder(path, OWNER_FILE, reader);
}

async function removeOwnedFolder(path: string, file: string) {
	const { owned, foreign } = await inspectOwnedFolder(path, file);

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

export function removeClaimFolder(path: string) {
	return removeOwnedFolder(path, OWNER_FILE);
}

export function removeTakeoverFolder(path: string) {
	return removeOwnedFolder(path, TAKER_FILE);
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

export function leftoverTakeover(folder: string) {
	const takeoverPath = join(folder, TAKEOVER_DIR);

	return new ChildWorktreeError(
		"claim-unreadable",
		`${takeoverPath} exists: another session is taking over this claim, or a takeover was interrupted; it is never removed automatically, delete ${takeoverPath} ${MANUAL_REMEDY}`,
	);
}

export async function findLeftoverTakeover(folder: string) {
	return (await pathExists(join(folder, TAKEOVER_DIR))) ? leftoverTakeover(folder) : undefined;
}

function writeOwner(claimPath: string, owner: ClaimOwner) {
	return replaceFile(join(claimPath, OWNER_FILE), `${JSON.stringify(owner)}\n`);
}

async function readClaimOwner(folder: string, reader?: ClaimFolderReader) {
	const claimPath = join(folder, CLAIM_DIR);

	if (!(await pathExists(claimPath))) return undefined;

	let contents: OwnedFolderContents;

	try {
		contents = await inspectClaimFolder(claimPath, reader);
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
		text = await readFile(join(claimPath, OWNER_FILE), "utf8");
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

type ClaimCreation = "created" | "claim-exists" | "folder-missing";

async function createClaim(folder: string, owner: ClaimOwner) {
	const claimPath = join(folder, CLAIM_DIR);

	// WARNING: rename() silently replaces an empty claim/ folder; this check keeps one in place to be reported as unreadable.
	if (await pathExists(claimPath)) return "claim-exists" satisfies ClaimCreation;

	const temporary = temporaryName(claimPath);

	// WARNING: ENOENT below means removeRecordsFolder moved the folder away, with this temporary claim inside if it existed.
	try {
		await mkdir(temporary);
		await writeOwner(temporary, owner);
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return "folder-missing" satisfies ClaimCreation;

		throw error;
	}

	try {
		await rename(temporary, claimPath);

		return "created" satisfies ClaimCreation;
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return "folder-missing" satisfies ClaimCreation;

		try {
			await removeClaimFolder(temporary);
		} catch (cleanupError) {
			if (Value.Check(MISSING_ENTRY_SCHEMA, cleanupError)) return "folder-missing" satisfies ClaimCreation;

			throw cleanupError;
		}

		if (Value.Check(EXISTING_ENTRY_SCHEMA, error)) return "claim-exists" satisfies ClaimCreation;

		throw error;
	}
}

async function enterTakeover(folder: string, taker: ProcessIdentity) {
	const takeoverPath = join(folder, TAKEOVER_DIR);

	try {
		await mkdir(takeoverPath);
	} catch (error) {
		if (Value.Check(EXISTING_ENTRY_SCHEMA, error)) throw leftoverTakeover(folder);

		throw error;
	}

	await replaceFile(join(takeoverPath, TAKER_FILE), `${JSON.stringify({ pid: taker.pid, pgid: taker.pgid })}\n`);

	return takeoverPath;
}

async function leaveTakeover(takeoverPath: string) {
	try {
		await removeTakeoverFolder(takeoverPath);
	} catch (error) {
		// WARNING: ENOENT means removeRecordsFolder moved the folder away with this marker inside; deleteMovedRecords deletes it there.
		if (!Value.Check(MISSING_ENTRY_SCHEMA, error)) throw error;
	}
}

async function takeOver(
	folder: string,
	owner: ClaimOwner,
	isGone: (holder: ClaimOwner) => Promise<boolean>,
	reader: ClaimFolderReader | undefined,
) {
	let takeoverPath: string;

	try {
		takeoverPath = await enterTakeover(folder, owner);
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return false;

		throw error;
	}

	let holder: ClaimOwner | undefined;

	try {
		holder = await readClaimOwner(folder, reader);

		if (holder !== undefined && !(await isGone(holder))) throw claimHeld(join(folder, CLAIM_DIR), holder);
	} catch (error) {
		await leaveTakeover(takeoverPath);
		throw error;
	}

	if (holder === undefined) {
		await leaveTakeover(takeoverPath);

		return false;
	}

	// WARNING: from here a failure must leave takeover/ in place: the claim may be half swapped, and a person must look.
	const stale = join(folder, staleClaimName(holder.nonce));

	await rename(join(folder, CLAIM_DIR), stale);
	const creation = await createClaim(folder, owner);

	await removeClaimFolder(stale);
	await removeTakeoverFolder(takeoverPath);

	return creation === "created";
}

function assertStillHeld(holder: ClaimOwner | undefined, folder: string, owner: ClaimOwner, action: string) {
	if (holder?.nonce === owner.nonce) return;

	const now = holder ? `it now belongs to session ${holder.sessionId} (PID ${holder.pid})` : "it no longer exists";

	throw new Error(`cannot ${action} the claim ${join(folder, CLAIM_DIR)} of session ${owner.sessionId}: ${now}`);
}

async function releaseClaim(folder: string, owner: ClaimOwner) {
	assertStillHeld(await readClaimOwner(folder), folder, owner, "release");

	// WARNING: no await between the nonce check above and this rename, so nobody sees a claim without its owner.
	const released = join(folder, releasedClaimName(owner.nonce));

	await rename(join(folder, CLAIM_DIR), released);
	await removeClaimFolder(released);
}

function heldClaim(folder: string, owner: ClaimOwner) {
	let releasing: Promise<void> | undefined;

	return {
		folder,
		owner,
		release: () => {
			// WARNING: assign before the first await, or a second call validates the old nonce after a new claimant took the slot.
			releasing ??= releaseClaim(folder, owner);

			return releasing;
		},
	} satisfies Claim;
}

function newOwner(claimant: Claimant) {
	return {
		pid: claimant.pid,
		pgid: claimant.pgid,
		sessionId: claimant.sessionId,
		nonce: newNonce(),
	} satisfies ClaimOwner;
}

export async function acquireClaim(folder: string, claimant: Claimant, options: ClaimOptions = {}) {
	assertAbsolute(folder, "the records folder");
	assertProcessIdentity(claimant, "a claimant");

	if (claimant.sessionId === "") throw new Error(`a claimant needs a session id, got ${JSON.stringify(claimant)}`);

	const owner = newOwner(claimant);
	const isGone = options.isGone ?? ((holder: ClaimOwner) => isProcessProvenGone(holder));
	const createFolder = options.createFolder ?? true;

	for (let round = 0; round < MAX_CLAIM_ROUNDS; round += 1) {
		// oxlint-disable-next-line no-await-in-loop -- each round acts on what the previous one saw
		if (createFolder) await mkdir(folder, { recursive: true });

		// oxlint-disable-next-line no-await-in-loop
		const takeover = await findLeftoverTakeover(folder);

		if (takeover !== undefined) throw takeover;

		// oxlint-disable-next-line no-await-in-loop
		const creation = await createClaim(folder, owner);

		if (creation === "created") return heldClaim(folder, owner);

		if (creation === "folder-missing") {
			if (createFolder) continue;

			throw new ChildWorktreeError("records-folder-missing", `the records folder ${folder} no longer exists`);
		}

		// oxlint-disable-next-line no-await-in-loop
		const holder = await readClaimOwner(folder, options.claimFolderReader);

		if (holder === undefined) continue;

		// oxlint-disable-next-line no-await-in-loop
		if (!(await isGone(holder))) throw claimHeld(join(folder, CLAIM_DIR), holder);

		if (options.takeOverStale === false) {
			throw new ChildWorktreeError(
				"claim-stale",
				`the claim ${join(folder, CLAIM_DIR)} is held by session ${holder.sessionId} (PID ${holder.pid}), which is gone`,
			);
		}

		// oxlint-disable-next-line no-await-in-loop
		if (await takeOver(folder, owner, isGone, options.claimFolderReader)) return heldClaim(folder, owner);
	}

	throw new ChildWorktreeError(
		"claim-held",
		`the claim ${join(folder, CLAIM_DIR)} changed hands ${MAX_CLAIM_ROUNDS} times while session ${claimant.sessionId} tried to take it`,
	);
}

export async function handOverClaim(claim: Claim, to: Claimant) {
	const claimPath = join(claim.folder, CLAIM_DIR);

	if (!Value.Check(CLAIMANT_SCHEMA, to)) {
		throw new Error(
			`cannot hand over the claim ${claimPath}: the new holder ${JSON.stringify(to)} needs a positive integer PID and process group and a session id`,
		);
	}

	assertStillHeld(await readClaimOwner(claim.folder), claim.folder, claim.owner, "hand over");

	const owner = newOwner(to);

	await writeOwner(claimPath, owner);

	return owner;
}

export async function adoptClaim(folder: string, claimant: Claimant) {
	const holder = await readClaimOwner(folder);

	if (holder === undefined || holder.pid !== claimant.pid || holder.pgid !== claimant.pgid) return undefined;

	return heldClaim(folder, holder);
}
