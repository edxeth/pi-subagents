import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isJsonObject, parseJson, readPositiveJsonNumber } from "./session-json.ts";

/**
 * Which process owns a top-level session's messages (ADR 0006, "Identity";
 * ticket 12, review rounds 2 and 3). Pi lets two processes open one session
 * file (two `pi --session` runs, or a resume while the first process lives);
 * only one of them may write the root record of the tree, read the session's
 * inbox and recover the letters claimed there.
 *
 * The lock is the folder `<tree>/root-owner.lock/`, holding one file named
 * after the owner's random token, with the owner's pid in it.
 *
 * - A claim stages a folder with its own token file and renames that folder
 *   onto the lock. POSIX renames a folder onto a missing or empty folder only,
 *   so of two claimants at most one wins; the other looks again.
 * - A pid that is gone (or a token file this version cannot read) is taken
 *   over: the claimant renames that owner's token file, by its token, out of
 *   the lock, which leaves the lock empty for its own claim. A token is never
 *   reused, so when the lock changed after the claimant looked, the rename
 *   finds no file and the claimant looks again; it never removes an owner it
 *   did not see.
 * - The owner still owns while its token file is in the lock; it releases by
 *   renaming that file out, and leaves the empty lock.
 *
 * The same pid takes its own claim back (a `/reload`, or the same session
 * again in one process). There is no heartbeat: an owner whose pid is gone
 * has crashed, and a reused pid makes it look alive, as for member records
 * (`tree-members.ts`). A claimant that crashes between its steps leaves at
 * most one staged folder or renamed-out token file in `root-owner.staging/`.
 *
 * Pi-free and typebox-free.
 */

const LOCK_FOLDER = "root-owner.lock";

/** Staged claims and token files renamed out of the lock; on the same file system as the lock, so renames are atomic. */
const STAGING_FOLDER = "root-owner.staging";

const TOKEN_BYTES = 16;

const FOLDER_MODE = 0o700;

const FILE_MODE = 0o600;

/**
 * How often a claim may find the lock changed under it before it gives up.
 * Each time another claimant or owner moved on; a claimant that sees a live
 * owner stops, so a few claimants racing settle within a handful of looks.
 */
const CLAIM_ATTEMPTS = 10;

/** Who claims: its pid, and how to tell whether another pid still runs. */
export interface RootClaimant {
	pid: number;
	alive(pid: number): boolean;
}

/** What a claim grants: kept by the owner, given back to check or release it. */
export interface RootGrant {
	token: string;
	pid: number;
}

export type RootOwnership = { owned: true; grant: RootGrant } | { owned: false; pid: number };

interface LockOwner {
	token: string;
	/** Undefined for a token file this version cannot read, or one removed since the listing; such an owner counts as gone. */
	pid: number | undefined;
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** What renaming a folder onto a folder that is not empty fails with: ENOTEMPTY on Linux, EEXIST on some systems. */
function isLockHeld(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && (error.code === "ENOTEMPTY" || error.code === "EEXIST");
}

function readPid(path: string): number | undefined {
	let text: string;

	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		// Renamed out since the listing: the takeover's rename by token finds no file, and the claimant looks again.
		if (isMissingFile(error)) return undefined;

		throw error;
	}

	try {
		const value = parseJson(text);

		return isJsonObject(value) ? readPositiveJsonNumber(value.pid) : undefined;
	} catch (error) {
		// A token file is staged whole, so only a hand-edited one fails to parse; its owner counts as gone.
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}
}

function lockOwners(lock: string): LockOwner[] {
	let tokens: string[];

	try {
		tokens = readdirSync(lock);
	} catch (error) {
		if (isMissingFile(error)) return [];

		throw error;
	}

	return tokens.map((token) => ({ token, pid: readPid(join(lock, token)) }));
}

/** Rename the token file `token` out of the lock and delete it; false when the lock no longer holds it. */
function renameOut(directory: string, token: string): boolean {
	const removed = join(directory, STAGING_FOLDER, `removed-${token}`);

	try {
		renameSync(join(directory, LOCK_FOLDER, token), removed);
	} catch (error) {
		if (isMissingFile(error)) return false;

		throw error;
	}

	unlinkSync(removed);

	return true;
}

/** Rename a staged claim of `pid` onto the lock; its token, or undefined when the lock is not empty. */
function install(directory: string, pid: number): string | undefined {
	const token = randomBytes(TOKEN_BYTES).toString("hex");
	const staged = join(directory, STAGING_FOLDER, `claim-${token}`);

	mkdirSync(staged, { mode: FOLDER_MODE });
	writeFileSync(join(staged, token), `${JSON.stringify({ pid, token, time: Date.now() })}\n`, { mode: FILE_MODE });

	try {
		renameSync(staged, join(directory, LOCK_FOLDER));

		return token;
	} catch (error) {
		rmSync(staged, { recursive: true, force: true });

		if (isLockHeld(error)) return undefined;

		throw error;
	}
}

/** Claim the session whose tree is `directory` for this process, unless a live other process owns it. */
export function claimRootOwnership(directory: string, claimant: RootClaimant): RootOwnership {
	const lock = join(directory, LOCK_FOLDER);
	mkdirSync(join(directory, STAGING_FOLDER), { recursive: true, mode: FOLDER_MODE });

	for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
		// One token file at most, since a claim lands only on an empty lock; more would be hand-made.
		const owners = lockOwners(lock);
		const own = owners.find((owner) => owner.pid === claimant.pid);

		if (own) return { owned: true, grant: { token: own.token, pid: claimant.pid } };
		const live = owners.find((owner) => owner.pid !== undefined && claimant.alive(owner.pid));

		if (live?.pid !== undefined) return { owned: false, pid: live.pid };

		// Every owner seen is gone; one already renamed out means the lock changed since this look.
		if (!owners.every((owner) => renameOut(directory, owner.token))) continue;
		const token = install(directory, claimant.pid);

		if (token !== undefined) return { owned: true, grant: { token, pid: claimant.pid } };
	}

	throw new Error(
		`Claiming the top-level session of the tree ${directory} found its lock changed ${CLAIM_ATTEMPTS} times in a row.`,
	);
}

/** The pid of the process that holds the claim on the session whose tree is `directory`; undefined when nobody does. */
export function rootOwnerPid(directory: string): number | undefined {
	return lockOwners(join(directory, LOCK_FOLDER)).find((owner) => owner.pid !== undefined)?.pid;
}

/** Whether `grant` still owns the session: its token file is in the lock. */
export function holdsRootOwnership(directory: string, grant: RootGrant): boolean {
	return existsSync(join(directory, LOCK_FOLDER, grant.token));
}

/** Give the session up; false when `grant` no longer owned it (a takeover after this process looked dead). */
export function releaseRootOwnership(directory: string, grant: RootGrant): boolean {
	mkdirSync(join(directory, STAGING_FOLDER), { recursive: true, mode: FOLDER_MODE });

	return renameOut(directory, grant.token);
}
