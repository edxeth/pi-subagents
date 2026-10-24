import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Value } from "typebox/value";
import { ChildWorktreeError } from "./errors.ts";
import type { ProcessIdentity } from "./liveness.ts";
import { EXISTING_ENTRY_SCHEMA, MANUAL_REMEDY, pathExists, replaceFile } from "./record-files.ts";

/**
 * The `takeover/` folder of a records folder (plan decision 6). Only its
 * creator may move a stale claim aside and take its place, so two takers
 * never swap one claim at once. It is never removed automatically: a
 * takeover interrupted after it moved the claim aside leaves it, with or
 * without a claim, and a person must look. No Pi imports: the detached
 * verifier supervisor loads this module.
 */

export const TAKEOVER_DIR = "takeover";

/** The taker's PID and process group inside `takeover/`. */
export const TAKER_FILE = "taker.json";

export function leftoverTakeover(takeoverPath: string): ChildWorktreeError {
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

/** Enter the exclusive `takeover/` folder. An existing one is reported, never removed. */
export async function enterTakeover(folder: string, taker: ProcessIdentity): Promise<string> {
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
