import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	linkSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { hasErrorCode } from "../../error-code.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonNumber, readJsonString } from "../../session/session-json.ts";
import { entriesIfPresent, isFsError } from "./fs-errors.ts";

// WARNING: a holder exists before its log and goes only on proof of its writer's end; prune and removal rely on both.
const HOLDER_SUFFIX = ".holder.json";

export const CREATOR_HOLDER = `creator${HOLDER_SUFFIX}`;

const LOG_SUFFIX = /\.log$/;

const MS_PER_SECOND = 1000;

const TEMPORARY_BYTES = 4;

export interface Birth {
	pid: number;
	startedAt: number;
}

export interface JobLogHolder {
	version: 1;
	starter: Birth;
	group?: Birth;
	groupPending?: true;
	recordsDir?: string;
}

export function ownBirth() {
	return { pid: process.pid, startedAt: Date.now() - process.uptime() * MS_PER_SECOND } satisfies Birth;
}

export function holderPathFor(logPath: string) {
	return logPath.replace(LOG_SUFFIX, "") + HOLDER_SUFFIX;
}

function writeTemporary(path: string, holder: JobLogHolder) {
	const temporary = `${path}.tmp-${process.pid}-${randomBytes(TEMPORARY_BYTES).toString("hex")}`;

	writeFileSync(temporary, JSON.stringify(holder), { mode: 0o600, flag: "wx" });

	return temporary;
}

// WARNING: by path, never creating a folder: a folder claimed for removal makes this fail, so no job starts there.
export function publishHolder(path: string, holder: JobLogHolder) {
	const temporary = writeTemporary(path, holder);

	try {
		linkSync(temporary, path);

		return true;
	} catch (error) {
		if (hasErrorCode(error, "EEXIST")) return false;

		throw error;
	} finally {
		rmSync(temporary, { force: true });
	}
}

export function replaceHolder(path: string, holder: JobLogHolder) {
	const temporary = writeTemporary(path, holder);

	try {
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });

		throw error;
	}
}

export function releaseHolder(path: string) {
	rmSync(path, { force: true });
}

export type HolderRead = { kind: "holder"; raw: string; holder: JobLogHolder } | { kind: "unreadable" };

export type HolderReads = ReadonlyMap<string, HolderRead>;

const UNREADABLE: HolderRead = { kind: "unreadable" };

function readBirth(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const pid = readJsonNumber(value.pid);
	const startedAt = readJsonNumber(value.startedAt);

	if (pid === undefined || !Number.isInteger(pid) || pid < 1 || startedAt === undefined) return undefined;

	return { pid, startedAt } satisfies Birth;
}

function parseHolder(raw: string) {
	let parsed: ReturnType<typeof parseJson>;

	try {
		parsed = parseJson(raw);
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}

	if (!isJsonObject(parsed) || parsed.version !== 1) return undefined;
	const starter = readBirth(parsed.starter);

	if (starter === undefined) return undefined;
	const holder: JobLogHolder = { version: 1, starter };

	if (parsed.group !== undefined) {
		const group = readBirth(parsed.group);

		if (group === undefined) return undefined;
		holder.group = group;
	}

	if (parsed.groupPending !== undefined) {
		if (parsed.groupPending !== true) return undefined;
		holder.groupPending = true;
	}

	if (parsed.recordsDir !== undefined) {
		const recordsDir = readJsonString(parsed.recordsDir);

		if (recordsDir === undefined) return undefined;
		holder.recordsDir = recordsDir;
	}

	return holder;
}

// WARNING: every holder-shaped entry counts, whatever its type: one that cannot be read safely is an unproven writer, never an absent one.
function holderNames(dir: string) {
	return entriesIfPresent(dir).filter((entry) => entry.name.endsWith(HOLDER_SUFFIX));
}

function readRegular(path: string) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

	try {
		return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : undefined;
	} finally {
		closeSync(fd);
	}
}

function readHolder(path: string) {
	try {
		const raw = readRegular(path);
		const holder = raw === undefined ? undefined : parseHolder(raw);

		return raw === undefined || holder === undefined
			? UNREADABLE
			: ({ kind: "holder", raw, holder } satisfies HolderRead);
	} catch (error) {
		if (!isFsError(error)) throw error;

		return error.code === "ENOENT" ? undefined : UNREADABLE;
	}
}

export function readHolders(folder: string) {
	const holders = new Map<string, HolderRead>();
	const dirs = [""].concat(entriesIfPresent(folder).flatMap((entry) => (entry.isDirectory() ? [entry.name] : [])));

	for (const dir of dirs) {
		for (const entry of holderNames(join(folder, dir))) {
			const name = dir === "" ? entry.name : join(dir, entry.name);
			const read = readHolder(join(folder, name));

			if (read !== undefined) holders.set(name, read);
		}
	}

	return holders;
}

export function sameHolders(a: HolderReads, b: HolderReads) {
	return (
		a.size === b.size &&
		[...a].every(([name, read]) => {
			const other = b.get(name);

			return read.kind === "holder" && other?.kind === "holder" && other.raw === read.raw;
		})
	);
}
