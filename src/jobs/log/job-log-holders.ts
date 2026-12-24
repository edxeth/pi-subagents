import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	type Dirent,
	fstatSync,
	linkSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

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

function fsCode(error: Error) {
	return "code" in error ? String(error.code) : undefined;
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
		if ((error instanceof Error ? fsCode(error) : undefined) === "EEXIST") return false;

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

function entriesOf(dir: string) {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (
			(error instanceof Error ? fsCode(error) : undefined) === "ENOENT" ||
			(error instanceof Error ? fsCode(error) : undefined) === "ENOTDIR"
		)
			return [] satisfies Dirent[];

		throw error;
	}
}

// WARNING: every holder-shaped entry counts, whatever its type: one that cannot be read safely is an unproven writer, never an absent one.
function holderNames(dir: string) {
	return entriesOf(dir).filter((entry) => entry.name.endsWith(HOLDER_SUFFIX));
}

function readRegular(path: string) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

	try {
		return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : "unreadable: not a regular file";
	} finally {
		closeSync(fd);
	}
}

function readRaw(path: string) {
	try {
		return readRegular(path);
	} catch (error) {
		const code = error instanceof Error ? fsCode(error) : undefined;

		if (code === "ENOENT") return undefined;

		if (code === "ELOOP") return "unreadable: a symbolic link";

		if (code !== undefined) return `unreadable: ${code}`;

		throw error;
	}
}

export function readHolders(folder: string) {
	const holders = new Map<string, string>();
	const dirs = [""].concat(entriesOf(folder).flatMap((entry) => (entry.isDirectory() ? [entry.name] : [])));

	for (const dir of dirs) {
		for (const entry of holderNames(join(folder, dir))) {
			const name = dir === "" ? entry.name : join(dir, entry.name);
			const raw = readRaw(join(folder, name));

			if (raw !== undefined) holders.set(name, raw);
		}
	}

	return holders;
}

export function sameHolders(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>) {
	return a.size === b.size && [...a].every(([name, raw]) => b.get(name) === raw);
}
