import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readPositiveJsonNumber } from "../../session/session-json.ts";
import { ensurePrivateFolder, isMissingFile, PRIVATE_FILE_MODE, PRIVATE_FOLDER_MODE } from "../private-files.ts";
import { readObjectFile } from "./tree-directory.ts";

const LOCK_FOLDER = "root-owner.lock";

const STAGING_FOLDER = "root-owner.staging";

const TOKEN_BYTES = 16;

const CLAIM_ATTEMPTS = 10;

export interface RootClaimant {
	pid: number;
	alive(pid: number): boolean;
}

export interface RootGrant {
	token: string;
	pid: number;
}

export type RootOwnership = { owned: true; grant: RootGrant } | { owned: false; pid: number };

interface LockOwner {
	token: string;
	pid: number | undefined;
}

function isLockHeld(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && (error.code === "ENOTEMPTY" || error.code === "EEXIST");
}

function lockOwners(lock: string) {
	let tokens: string[];

	try {
		tokens = readdirSync(lock);
	} catch (error) {
		if (isMissingFile(error)) return [] satisfies LockOwner[];

		throw error;
	}

	return tokens.map((token) => ({
		token,
		pid: readPositiveJsonNumber(readObjectFile(join(lock, token))?.pid),
	})) satisfies LockOwner[];
}

function renameOut(directory: string, token: string) {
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

function install(directory: string, pid: number) {
	const token = randomBytes(TOKEN_BYTES).toString("hex");
	const staged = join(directory, STAGING_FOLDER, `claim-${token}`);

	mkdirSync(staged, { mode: PRIVATE_FOLDER_MODE });
	writeFileSync(join(staged, token), `${JSON.stringify({ pid, token, time: Date.now() })}\n`, {
		mode: PRIVATE_FILE_MODE,
	});

	try {
		renameSync(staged, join(directory, LOCK_FOLDER));

		return token;
	} catch (error) {
		rmSync(staged, { recursive: true, force: true });

		if (isLockHeld(error)) return undefined;

		throw error;
	}
}

export function claimRootOwnership(directory: string, claimant: RootClaimant) {
	const lock = join(directory, LOCK_FOLDER);
	ensurePrivateFolder(join(directory, STAGING_FOLDER));

	for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
		const owners = lockOwners(lock);
		const own = owners.find((owner) => owner.pid === claimant.pid);

		if (own) return { owned: true, grant: { token: own.token, pid: claimant.pid } } satisfies RootOwnership;
		const live = owners.find((owner) => owner.pid !== undefined && claimant.alive(owner.pid));

		if (live?.pid !== undefined) return { owned: false, pid: live.pid } satisfies RootOwnership;

		if (!owners.every((owner) => renameOut(directory, owner.token))) continue;
		const token = install(directory, claimant.pid);

		if (token !== undefined) return { owned: true, grant: { token, pid: claimant.pid } } satisfies RootOwnership;
	}

	throw new Error(
		`Claiming the top-level session of the tree ${directory} found its lock changed ${CLAIM_ATTEMPTS} times in a row.`,
	);
}

export function rootOwnerPid(directory: string) {
	return lockOwners(join(directory, LOCK_FOLDER)).find((owner) => owner.pid !== undefined)?.pid;
}

export function holdsRootOwnership(directory: string, grant: RootGrant) {
	return existsSync(join(directory, LOCK_FOLDER, grant.token));
}

export function releaseRootOwnership(directory: string, grant: RootGrant) {
	ensurePrivateFolder(join(directory, STAGING_FOLDER));

	return renameOut(directory, grant.token);
}
