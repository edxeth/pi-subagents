import type { Stats } from "node:fs";
import { lstat, open, readdir, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type InboxFolder, isInboxFileName } from "../messaging/inbox-names.ts";
import { isJsonObject, parseJson, readJsonString } from "./session-json.ts";

const SIDECAR_KINDS = [
	"ext",
	"inbox",
	"state",
	"worktree",
	"exit",
	"task-budget",
	"durable-wait",
	"timeout",
	"progress",
	"wait",
	"wait-end",
	"vf-attempt",
	"run-usage",
] as const;

export type SessionSidecarKind = (typeof SIDECAR_KINDS)[number];

export const ORPHAN_SIDECAR_MIN_AGE_MS = 24 * 60 * 60 * 1000;

const UUID_V4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

const SIDECAR_NAME = new RegExp(
	String.raw`^(.+\.jsonl)\.(?:(${SIDECAR_KINDS.filter((kind) => kind !== "run-usage").join("|")})|(run-usage)-${UUID_V4})$`,
	"s",
);

const KNOWN_KINDS: ReadonlySet<string> = new Set(SIDECAR_KINDS);

const INBOX_FOLDERS: ReadonlySet<string> = new Set(["claimed", "receipts"]);

const HEADER_BYTES = 4096;

export function sessionSidecarPath(sessionFile: string, kind: SessionSidecarKind) {
	return `${sessionFile}.${kind}`;
}

function isSidecarKind(value: string): value is SessionSidecarKind {
	return KNOWN_KINDS.has(value);
}

export function parseSidecarName(name: string) {
	const match = SIDECAR_NAME.exec(name);
	const kind = match?.[2] ?? match?.[3];

	if (!match?.[1] || kind === undefined || !isSidecarKind(kind)) return undefined;

	return { session: match[1], kind };
}

function hasErrorCode(error: unknown, codes: readonly string[]): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && codes.includes(String(error.code));
}

async function lstatIfPresent(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (hasErrorCode(error, ["ENOENT"])) return undefined;

		throw error;
	}
}

// WARNING: a name that is not valid UTF-8 decodes to another path, so a folder holding one is never judged.
async function exactNames(folder: string) {
	let raw: Buffer[];

	try {
		raw = await readdir(folder, { encoding: "buffer" });
	} catch (error) {
		if (hasErrorCode(error, ["ENOENT"])) return undefined;

		throw error;
	}

	const names = raw.map((name) => name.toString("utf8"));
	const exact = names.every((name, index) => Buffer.from(name, "utf8").equals(raw[index] ?? Buffer.alloc(0)));

	return { names, exact };
}

interface Inspected {
	path: string;
	stat: Stats;
	sidecar: boolean;
}

type Inspection = Inspected[] | undefined;

async function inspectInboxFolder(path: string, folder: InboxFolder, stat: Stats) {
	const listing = await exactNames(path);

	if (listing === undefined || !listing.exact) return undefined;
	const leaves: Inspected[] = [];
	const folders: Inspected[] = [];

	for (const name of listing.names) {
		const entryPath = join(path, name);
		// oxlint-disable-next-line no-await-in-loop -- an inbox holds few entries
		const entry = await lstatIfPresent(entryPath);

		if (entry === undefined) return undefined;

		if (folder === "inbox" && entry.isDirectory() && INBOX_FOLDERS.has(name)) {
			// oxlint-disable-next-line no-await-in-loop -- see above
			const inner = await inspectInboxFolder(entryPath, name === "claimed" ? "claimed" : "receipts", entry);

			if (inner === undefined) return undefined;
			leaves.push(...inner);
		} else if (entry.isFile() && isInboxFileName(folder, name)) {
			leaves.push({ path: entryPath, stat: entry, sidecar: false });
		} else {
			return undefined;
		}
	}

	folders.push({ path, stat, sidecar: folder === "inbox" });

	return [...leaves, ...folders] satisfies Inspection;
}

async function firstLine(path: string) {
	let file;

	try {
		file = await open(path, "r");
	} catch (error) {
		if (hasErrorCode(error, ["ENOENT"])) return undefined;

		throw error;
	}

	try {
		const buffer = Buffer.alloc(HEADER_BYTES);
		const { bytesRead } = await file.read(buffer, 0, HEADER_BYTES, 0);
		const end = buffer.subarray(0, bytesRead).indexOf(0x0a);

		return buffer.subarray(0, end === -1 ? bytesRead : end).toString("utf8");
	} finally {
		await file.close();
	}
}

function isSessionHeader(line: string) {
	try {
		const value = parseJson(line);

		return isJsonObject(value) && readJsonString(value.type) === "session";
	} catch (error) {
		if (error instanceof SyntaxError) return false;

		throw error;
	}
}

function isLivePid(text: string) {
	const pid = Number(text.trim());

	if (!Number.isInteger(pid) || pid <= 0) return false;

	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return hasErrorCode(error, ["EPERM"]);
	}
}

async function inspectSidecar(path: string, kind: SessionSidecarKind) {
	const stat = await lstatIfPresent(path);

	if (stat === undefined) return undefined;

	if (kind === "inbox") return stat.isDirectory() ? inspectInboxFolder(path, "inbox", stat) : undefined;

	if (!stat.isFile()) return undefined;
	const line = await firstLine(path);

	if (line === undefined || isSessionHeader(line)) return undefined;

	if (kind === "durable-wait" && isLivePid(line)) return undefined;

	return [{ path, stat, sidecar: true }] satisfies Inspection;
}

function unchanged(before: Stats, after: Stats | undefined) {
	if (after === undefined || after.dev !== before.dev || after.ino !== before.ino) return false;

	return before.isDirectory() || (after.mtimeMs === before.mtimeMs && after.size === before.size);
}

// WARNING: removes only what was inspected, one entry at a time, and a folder only when empty: a file written meanwhile stays.
async function removeInspected(items: readonly Inspected[]) {
	const removed: string[] = [];

	for (const item of items) {
		// oxlint-disable-next-line no-await-in-loop -- each removal checks the entry it inspected
		if (!unchanged(item.stat, await lstatIfPresent(item.path))) break;

		try {
			// oxlint-disable-next-line no-await-in-loop -- see above
			await (item.stat.isDirectory() ? rmdir(item.path) : unlink(item.path));
		} catch (error) {
			if (hasErrorCode(error, ["ENOENT", "ENOTEMPTY", "EEXIST"])) break;

			throw error;
		}

		if (item.sidecar) removed.push(item.path);
	}

	return removed;
}

export interface RemoveOrphanSidecarsOptions {
	now?: number;
	keep?: string;
	beforeRemove?: (sessionFile: string) => Promise<void> | void;
}

function groupBySession(folder: string, names: readonly string[], keep: string | undefined) {
	const groups = new Map<string, Array<{ path: string; kind: SessionSidecarKind }>>();

	for (const name of names) {
		const sidecar = parseSidecarName(name);
		const path = join(folder, name);

		if (sidecar === undefined || resolve(path) === keep) continue;
		const sessionFile = join(folder, sidecar.session);
		groups.set(sessionFile, [...(groups.get(sessionFile) ?? []), { path, kind: sidecar.kind }]);
	}

	return groups;
}

// WARNING: Pi writes a session file only after its first message, so a young side file without one may belong to a session that is starting; a session's side files go together, and only when none changed for a day.
// WARNING: another process can still write between the last check and a removal; only side files of a session without a session file for a day are at stake.
export async function removeOrphanSidecars(folder: string, options: RemoveOrphanSidecarsOptions = {}) {
	const now = options.now ?? Date.now();
	const keep = options.keep === undefined ? undefined : resolve(options.keep);
	const listing = await exactNames(folder);
	const removed: string[] = [];

	if (listing === undefined) return removed;
	const names = listing.names.filter((name) => !name.includes("\uFFFD"));

	for (const [sessionFile, sidecars] of groupBySession(folder, names, keep)) {
		// oxlint-disable-next-line no-await-in-loop -- one session at a time keeps the sweep's file use small
		if ((await lstatIfPresent(sessionFile)) !== undefined) continue;
		const items: Inspected[] = [];

		for (const sidecar of sidecars) {
			// oxlint-disable-next-line no-await-in-loop -- see above
			const inspected = await inspectSidecar(sidecar.path, sidecar.kind);

			if (inspected === undefined) {
				items.length = 0;
				break;
			}

			items.push(...inspected);
		}

		if (items.length === 0 || items.some((item) => now - item.stat.mtimeMs < ORPHAN_SIDECAR_MIN_AGE_MS)) continue;
		// oxlint-disable-next-line no-await-in-loop -- see above
		await options.beforeRemove?.(sessionFile);

		// oxlint-disable-next-line no-await-in-loop -- see above
		if ((await lstatIfPresent(sessionFile)) !== undefined) continue;
		// oxlint-disable-next-line no-await-in-loop -- see above
		removed.push(...(await removeInspected(items)));
	}

	return removed;
}

async function subfolders(root: string) {
	try {
		const entries = await readdir(root, { withFileTypes: true });

		return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
	} catch (error) {
		if (hasErrorCode(error, ["ENOENT"])) return [];

		throw error;
	}
}

// WARNING: only Pi's sessions folder is swept, and only by a session stored there; a session elsewhere (tests, --session, --session-dir) sweeps nothing.
export async function sweepOrphanSidecars(sessionFile: string | undefined, sessionsRoot: string, now = Date.now()) {
	const root = resolve(sessionsRoot);

	if (sessionFile === undefined || resolve(dirname(dirname(sessionFile))) !== root) return [];
	const removed: string[] = [];

	for (const folder of await subfolders(root)) {
		// oxlint-disable-next-line no-await-in-loop -- one folder at a time keeps the sweep's file use small
		removed.push(...(await removeOrphanSidecars(folder, { now, keep: sessionFile })));
	}

	return removed;
}
