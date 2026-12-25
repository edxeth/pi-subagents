import { closeSync, existsSync, fstatSync, ftruncateSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { hasFsCode } from "./fs-errors.ts";
import { charStartAtOrAfter, unfinishedTail } from "./job-log-text.ts";

export const LOG_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

export const LOG_SIZE_POLL_MS = 100;

export const LOG_TAIL_BYTES = 64 * 1024;

export const LOG_CUT_MARKER_PREFIX = "[pi-subagents] log cut at ";

export const LOG_CUT_MARKER_MAX_BYTES = 160;

const CUT_NUMBER = /\(cut (\d+)\)\n/;

const BYTES_PER_KIB = 1024;

export function formatBinaryBytes(bytes: number) {
	if (bytes >= BYTES_PER_KIB * BYTES_PER_KIB) return `${bytes / (BYTES_PER_KIB * BYTES_PER_KIB)} MiB`;

	return `${bytes / BYTES_PER_KIB} KiB`;
}

export function openNewLog(logPath: string) {
	try {
		return openSync(logPath, "ax");
	} catch (error) {
		if (hasFsCode(error, "EEXIST")) return undefined;

		throw error;
	}
}

function cutMarker(limitBytes: number, cut: number) {
	return `${LOG_CUT_MARKER_PREFIX}${formatBinaryBytes(limitBytes)}: earlier output was dropped (cut ${cut})\n`;
}

export function readCutNumber(logHead: Buffer) {
	const head = logHead.toString("latin1");

	return head.startsWith(LOG_CUT_MARKER_PREFIX) ? Number(CUT_NUMBER.exec(head)?.[1] ?? 0) : 0;
}

export function cutLog(logPath: string, limitBytes: number, cut: number) {
	const fd = openSync(logPath, "a");

	try {
		ftruncateSync(fd, 0);
		writeSync(fd, cutMarker(limitBytes, cut));
	} finally {
		closeSync(fd);
	}
}

export interface LogSizeWatch {
	limitBytes: number;
	isWriterAlive: () => boolean;
	onCut: (cut: number) => void;
	onGrow?: () => void;
}

export function watchLogSize(logPath: string, watch: LogSizeWatch) {
	let cuts = 0;
	let lastSize = 0;
	let lastChange = 0;

	const timer = setInterval(() => {
		if (!watch.isWriterAlive() || !existsSync(logPath)) {
			clearInterval(timer);

			return;
		}

		const { size, mtimeMs } = statSync(logPath);

		if (size > 0 && (size !== lastSize || mtimeMs !== lastChange)) {
			lastSize = size;
			lastChange = mtimeMs;
			watch.onGrow?.();
		}

		if (size <= watch.limitBytes) return;
		cuts++;
		cutLog(logPath, watch.limitBytes, cuts);
		watch.onCut(cuts);
	}, LOG_SIZE_POLL_MS);

	timer.unref();

	return () => clearInterval(timer);
}

const CUT_MARK = "…";

export interface LogEnd {
	text: string;
	cut: boolean;
}

export function readLogEnd(logPath: string, bytes: number, ended: boolean) {
	let fd: number;

	try {
		fd = openSync(logPath, "r");
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return undefined;

		throw error;
	}

	try {
		const size = fstatSync(fd).size;
		const room = Math.min(size, bytes);
		const buffer = Buffer.alloc(room);
		const read = readSync(fd, buffer, 0, room, size - room);

		return logEnd(buffer.subarray(0, read), size - room > 0, bytes, ended);
	} finally {
		closeSync(fd);
	}
}

// WARNING: only a running job's last character can still be completed; an ended job's incomplete one is decoded.
function logEnd(end: Buffer, earlierDropped: boolean, bytes: number, ended: boolean) {
	const finished = ended ? end : end.subarray(0, end.length - unfinishedTail(end));
	const start = earlierDropped ? charStartAtOrAfter(finished, 0) : 0;
	const encoded = Buffer.from(finished.subarray(start).toString("utf8"));

	if (!earlierDropped && start === 0 && encoded.length <= bytes)
		return { text: encoded.toString("utf8"), cut: false } satisfies LogEnd;
	const room = Math.max(0, bytes - Buffer.byteLength(CUT_MARK));
	const kept = encoded.subarray(charStartAtOrAfter(encoded, Math.max(0, encoded.length - room)));

	return { text: `${CUT_MARK}${kept.toString("utf8")}`, cut: true } satisfies LogEnd;
}

export interface LogTail {
	lines: string[];
	more: boolean;
	gone?: true;
}

export function readLogTail(logPath: string, lines: number) {
	if (!existsSync(logPath)) return { lines: [], more: false, gone: true } satisfies LogTail;
	const size = statSync(logPath).size;
	const start = Math.max(0, size - LOG_TAIL_BYTES);
	const buffer = Buffer.alloc(size - start);
	const fd = openSync(logPath, "r");

	try {
		readSync(fd, buffer, 0, buffer.length, start);
	} finally {
		closeSync(fd);
	}

	const text = buffer.toString("utf8").replace(/\n$/, "");
	const all = text.length === 0 ? [] : text.split("\n");

	if (start > 0) all.shift();

	return { lines: all.slice(-lines), more: start > 0 || all.length > lines } satisfies LogTail;
}
