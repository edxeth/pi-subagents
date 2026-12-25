import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { LOG_CUT_MARKER_MAX_BYTES, readCutNumber } from "./background-job-log.ts";
import { isFsError } from "./fs-errors.ts";
import type { TrustedJobLog } from "./job-log-place.ts";

export interface OpenJobLog {
	fd: number;
	size: number;
	ino: number;
}

export type JobLogOpen = { kind: "ok"; log: OpenJobLog } | { kind: "gone" } | { kind: "unavailable"; reason: string };

const REASONS = new Map([
	["ELOOP", "it is a symbolic link"],
	["EACCES", "permission denied"],
	["EPERM", "permission denied"],
	["ENOTDIR", "a part of its path is not a folder"],
	["EISDIR", "it is a folder"],
]);

const FINGERPRINT_BYTES = 4096;

const FINGERPRINT_CHARS = 16;

function unavailable(reason: string) {
	return { kind: "unavailable", reason } satisfies JobLogOpen;
}

// WARNING: the root itself must be a folder, not a link; its ancestors may be links (macOS's /var -> /private/var).
function folderIsReal(trusted: TrustedJobLog) {
	const folder = dirname(trusted.path);

	if (!lstatSync(trusted.root).isDirectory()) return false;

	return realpathSync(folder) === join(realpathSync(trusted.root), relative(trusted.root, folder));
}

// WARNING: the open follows folders: a folder swapped for a link before the open reaches another file, so check after it.
function stillAtPath(trusted: TrustedJobLog, fd: number) {
	const opened = fstatSync(fd);

	try {
		const now = lstatSync(trusted.path);

		return folderIsReal(trusted) && now.dev === opened.dev && now.ino === opened.ino;
	} catch (error) {
		if (isFsError(error)) return false;

		throw error;
	}
}

function inspect(trusted: TrustedJobLog, fd: number) {
	if (!stillAtPath(trusted, fd)) return unavailable("it was moved or replaced while it was opened");
	const stats = fstatSync(fd);

	if (stats.isDirectory()) return unavailable("it is a folder");

	if (!stats.isFile()) return unavailable("it is not a regular file");

	if (stats.nlink !== 1) return unavailable(`it has ${stats.nlink} hard links, so it may be another file`);

	return { kind: "ok", log: { fd, size: stats.size, ino: stats.ino } } satisfies JobLogOpen;
}

export type OpenFile = (path: string, flags: number) => number;

export function openJobLog(trusted: TrustedJobLog, open: OpenFile = openSync) {
	let fd: number;

	try {
		if (!folderIsReal(trusted)) return unavailable("its folder is reached through a symbolic link");

		fd = open(trusted.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (!isFsError(error)) throw error;

		if (error.code === "ENOENT") return { kind: "gone" } satisfies JobLogOpen;

		return unavailable(REASONS.get(error.code) ?? error.code);
	}

	try {
		const opened = inspect(trusted, fd);

		if (opened.kind !== "ok") closeSync(fd);

		return opened;
	} catch (error) {
		closeSync(fd);

		throw error;
	}
}

export function closeJobLog(log: OpenJobLog) {
	closeSync(log.fd);
}

export function readLogBytes(log: OpenJobLog, position: number, length: number) {
	const from = Math.max(0, Math.min(position, log.size));
	const wanted = Math.max(0, Math.min(length, log.size - from));
	const buffer = Buffer.allocUnsafe(wanted);
	let filled = 0;

	while (filled < wanted) {
		const read = readSync(log.fd, buffer, filled, wanted - filled, from + filled);

		if (read === 0) break;
		filled += read;
	}

	return buffer.subarray(0, filled);
}

// WARNING: the identity covers the log's first 4 KiB and the 4 KiB before the offset, not a same-user rewrite between.
export function logIdentity(log: OpenJobLog, offset: number) {
	const head = readLogBytes(log, 0, Math.min(offset, FINGERPRINT_BYTES));
	const before = readLogBytes(log, Math.max(0, offset - FINGERPRINT_BYTES), Math.min(offset, FINGERPRINT_BYTES));
	const fingerprint = createHash("sha256").update(head).update(before).digest("hex").slice(0, FINGERPRINT_CHARS);

	const cutNumber = readCutNumber(readLogBytes(log, 0, LOG_CUT_MARKER_MAX_BYTES));

	return `${log.ino}.${cutNumber}.${fingerprint}`;
}
