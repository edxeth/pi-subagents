import { closeSync, existsSync, ftruncateSync, openSync, readSync, statSync, writeSync } from "node:fs";

export const LOG_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

export const LOG_SIZE_POLL_MS = 100;

const LOG_TAIL_BYTES = 64 * 1024;

export const LOG_CUT_MARKER_PREFIX = "[pi-subagents] log cut at ";

const BYTES_PER_KIB = 1024;

export function formatBinaryBytes(bytes: number) {
	if (bytes >= BYTES_PER_KIB * BYTES_PER_KIB) return `${bytes / (BYTES_PER_KIB * BYTES_PER_KIB)} MiB`;

	return `${bytes / BYTES_PER_KIB} KiB`;
}

export function openNewLog(logPath: string) {
	try {
		return openSync(logPath, "ax");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") return undefined;

		throw error;
	}
}

function cutMarker(limitBytes: number, cut: number) {
	return `${LOG_CUT_MARKER_PREFIX}${formatBinaryBytes(limitBytes)}: earlier output was dropped (cut ${cut})\n`;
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
}

export function watchLogSize(logPath: string, watch: LogSizeWatch) {
	let cuts = 0;

	const timer = setInterval(() => {
		if (!watch.isWriterAlive() || !existsSync(logPath)) {
			clearInterval(timer);

			return;
		}

		if (statSync(logPath).size <= watch.limitBytes) return;
		cuts++;
		cutLog(logPath, watch.limitBytes, cuts);
		watch.onCut(cuts);
	}, LOG_SIZE_POLL_MS);

	timer.unref();

	return () => clearInterval(timer);
}

interface LogTail {
	lines: string[];
	more: boolean;
}

export function readLogTail(logPath: string, lines: number) {
	if (!existsSync(logPath)) return { lines: [], more: false } satisfies LogTail;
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
