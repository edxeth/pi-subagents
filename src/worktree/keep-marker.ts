import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { quoteForShell } from "./git.ts";
import {
	assertAbsolute,
	finishedName,
	KEEP_DIR,
	MISSING_ENTRY_SCHEMA,
	NONCE_SOURCE,
	newNonce,
	replaceFile,
} from "./record-files.ts";

export interface ContinuedChild {
	name: string;
	cwd: string;
}

const CONTINUED_CHILD_SCHEMA = Type.Object({ name: Type.String({ minLength: 1 }), cwd: Type.String() });

const ENTRY_PATTERN = new RegExp(`^${NONCE_SOURCE}\\.json$`);

async function readEntry(path: string) {
	try {
		const parsed: unknown = JSON.parse(await readFile(path, "utf8"));

		return Value.Check(CONTINUED_CHILD_SCHEMA, parsed) ? parsed.name : "an unreadable entry";
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return undefined;

		return "an unreadable entry";
	}
}

export async function readContinuedChildren(folder: string) {
	let names: string[];

	try {
		names = await readdir(join(folder, KEEP_DIR));
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return undefined;

		throw error;
	}

	const entries = await Promise.all(
		names.filter((name) => ENTRY_PATTERN.test(name)).map((name) => readEntry(join(folder, KEEP_DIR, name))),
	);

	return entries.filter((entry) => entry !== undefined);
}

export async function recordContinuedChild(folder: string, child: ContinuedChild) {
	assertAbsolute(folder, "the records folder");
	const keep = join(folder, KEEP_DIR);

	await mkdir(keep, { recursive: true });
	await replaceFile(join(keep, `${newNonce()}.json`), `${JSON.stringify({ name: child.name, cwd: child.cwd })}\n`);
}

export function isKeepEntryName(name: string) {
	return ENTRY_PATTERN.test(finishedName(name));
}

export function keptForContinuedChildrenReason(worktreePath: string, branch: string, names: readonly string[]) {
	const recorded = names.length === 0 ? "" : ` (recorded: ${[...new Set(names)].join(", ")})`;

	return `nothing was captured, because a subagent launched with parent-close-policy: continue works in this folder${recorded} and may outlive the child, so pi-subagents never captures or removes this worktree. The child's work is only in the folder. Once no subagent works there any more, check the folder, save what you need (for example commit it on branch \`${branch}\`), then remove it yourself with \`git worktree unlock ${quoteForShell(worktreePath)}\` and \`git worktree remove ${quoteForShell(worktreePath)}\``;
}
