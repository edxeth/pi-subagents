import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Value } from "typebox/value";
import { ChildWorktreeError } from "./errors.ts";
import type { ProcessIdentity } from "./liveness.ts";
import { EXISTING_ENTRY_SCHEMA, MANUAL_REMEDY, pathExists, replaceFile } from "./record-files.ts";

export const TAKEOVER_DIR = "takeover";

export const TAKER_FILE = "taker.json";

export function leftoverTakeover(takeoverPath: string) {
	return new ChildWorktreeError(
		"claim-unreadable",
		`${takeoverPath} exists: another session is taking over this claim, or a takeover was interrupted; it is never removed automatically, delete ${takeoverPath} ${MANUAL_REMEDY}`,
	);
}

export async function findLeftoverTakeover(folder: string) {
	const takeoverPath = join(folder, TAKEOVER_DIR);

	return (await pathExists(takeoverPath)) ? leftoverTakeover(takeoverPath) : undefined;
}

export async function enterTakeover(folder: string, taker: ProcessIdentity) {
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
