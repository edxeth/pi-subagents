import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isJsonObject, parseJson, readPositiveJsonNumber } from "./session-json.ts";

/**
 * Which process owns a top-level session's messages (ADR 0006, "Identity";
 * ticket 12, review round 2). Pi lets two processes open one session file
 * (two `pi --session` runs, or a resume while the first process lives); only
 * one of them may write the root record of the tree, read the session's inbox
 * and recover the letters claimed there.
 *
 * The claim is a file per generation in `<tree>/root-owner/`, `<n>.json`
 * with the owner's pid; the highest generation is the owner. A claim is
 * written to a temporary file and linked into place, so it appears whole and
 * at most once for a generation, like the inbox's claim rename. There is no
 * heartbeat: an owner whose pid is gone has crashed, and the next process
 * claims the next generation and removes the older files. The same pid takes
 * its own claim back (a `/reload`, or the same session again in one
 * process). A reused pid makes a crashed owner look alive, as for member
 * records (`tree-members.ts`).
 *
 * Pi-free and typebox-free.
 */

const OWNER_FOLDER = "root-owner";

const OWNER_SUFFIX = ".json";

const FOLDER_MODE = 0o700;

const FILE_MODE = 0o600;

/** A claim can lose a race to another claimant only so often before the winner is alive and refuses this one. */
const CLAIM_ATTEMPTS = 3;

export type RootOwnership = { owned: true; generation: number } | { owned: false; pid: number };

interface OwnerClaim {
	generation: number;
	/** Undefined for a claim file this version cannot read; such an owner counts as gone. */
	pid: number | undefined;
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isTaken(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function readPid(path: string): number | undefined {
	let text: string;

	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		// Removed by a takeover between the listing and the read: the next listing decides.
		if (isMissingFile(error)) return undefined;

		throw error;
	}

	try {
		const value = parseJson(text);

		return isJsonObject(value) ? readPositiveJsonNumber(value.pid) : undefined;
	} catch (error) {
		// A claim is linked whole, so only a hand-edited file fails to parse; its owner counts as gone.
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}
}

function generations(folder: string): number[] {
	return readdirSync(folder)
		.filter((name) => /^\d+\.json$/.test(name))
		.map((name) => Number(name.slice(0, -OWNER_SUFFIX.length)));
}

function currentClaim(folder: string): OwnerClaim | undefined {
	const generation = Math.max(0, ...generations(folder));

	return generation === 0 ? undefined : { generation, pid: readPid(join(folder, `${generation}${OWNER_SUFFIX}`)) };
}

/** Write the claim of `generation`; false when another process claimed it first. */
function claim(folder: string, generation: number): boolean {
	const temporary = join(folder, `.${generation}.${process.pid}.tmp`);

	writeFileSync(temporary, `${JSON.stringify({ pid: process.pid })}\n`, { mode: FILE_MODE });

	try {
		linkSync(temporary, join(folder, `${generation}${OWNER_SUFFIX}`));

		return true;
	} catch (error) {
		if (isTaken(error)) return false;

		throw error;
	} finally {
		unlinkSync(temporary);
	}
}

function removeOlder(folder: string, generation: number): void {
	for (const older of generations(folder).filter((value) => value < generation)) {
		try {
			unlinkSync(join(folder, `${older}${OWNER_SUFFIX}`));
		} catch (error) {
			// Another claimant removed it first.
			if (!isMissingFile(error)) throw error;
		}
	}
}

/** Claim the session whose tree is `directory` for this process, unless a live other process owns it. */
export function claimRootOwnership(directory: string, alive: (pid: number) => boolean): RootOwnership {
	const folder = join(directory, OWNER_FOLDER);
	mkdirSync(folder, { recursive: true, mode: FOLDER_MODE });

	for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
		const current = currentClaim(folder);

		if (current?.pid === process.pid) return { owned: true, generation: current.generation };

		if (current?.pid !== undefined && alive(current.pid)) return { owned: false, pid: current.pid };
		const next = (current?.generation ?? 0) + 1;

		if (claim(folder, next)) {
			removeOlder(folder, next);

			return { owned: true, generation: next };
		}
	}

	throw new Error(`Claiming the top-level session of the tree ${directory} lost ${CLAIM_ATTEMPTS} races in a row.`);
}

/** Whether `generation` is still the session's owner: a takeover after a crash makes a later one current. */
export function ownsRoot(directory: string, generation: number): boolean {
	const current = currentClaim(join(directory, OWNER_FOLDER));

	return current?.generation === generation && current.pid === process.pid;
}

/** Give the session up: remove this process's claim, when it is still the current one. */
export function releaseRootOwnership(directory: string, generation: number): void {
	if (!ownsRoot(directory, generation)) return;

	try {
		unlinkSync(join(directory, OWNER_FOLDER, `${generation}${OWNER_SUFFIX}`));
	} catch (error) {
		if (!isMissingFile(error)) throw error;
	}
}
