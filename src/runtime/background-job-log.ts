import { closeSync, existsSync, ftruncateSync, openSync, readSync, statSync, writeSync } from "node:fs";

/**
 * The log file of a background job (`background-jobs.ts`; ADR 0007 item 9):
 * the file the job's shell writes to, through the descriptor it inherits as
 * its stdout and stderr. Pi holds no pipe: the child writes straight to the
 * file, so the only handle Pi keeps on the job is its exit.
 *
 * The log is created in append mode (O_APPEND). That is what lets the size
 * cap cut a log in place while the child keeps writing: a cut truncates the
 * file to nothing and writes a marker line, and the child's next write lands
 * at the new end, because an append-mode descriptor seeks to the end before
 * each write. Without append mode the child would keep its old offset and the
 * truncated file would grow back as a sparse file of NUL bytes up to that
 * offset (verified on Linux; the same contract on macOS: write(2) with
 * O_APPEND). A program that reopens `/dev/stdout` by path on Linux gets a
 * descriptor without append mode and keeps its own offset: its cut log then
 * holds a hole, which takes no disk space, so the cap still bounds what the
 * log uses on disk; only the count of cuts grows faster.
 *
 * The cap is a poll: `watchLogSize` reads the log's size every
 * `LOG_SIZE_POLL_MS` while the writer lives and cuts the log once it has
 * passed the limit, so the log can pass the limit by what the writer puts
 * out within one interval before the next check (a `yes`-like loop writes
 * hundreds of MB per second). An `fs.watch` would fire for every write of a
 * chatty child (tens of thousands of callbacks per second, measured) and
 * burn the Pi process's loop; one `stat` per interval costs nothing.
 *
 * Typebox-free and Pi-free: `background-jobs.ts` imports this module, and
 * the child extension graph imports that one at startup.
 */

/** A job's log is cut in place once it passes this size (ADR 0007 item 9). */
export const LOG_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

/** How often the size of a running job's log is checked. */
export const LOG_SIZE_POLL_MS = 100;

/** The last bytes of a log a tail reads; a line count applies within them. */
const LOG_TAIL_BYTES = 64 * 1024;

/** The marker line a cut leaves starts with this; a reader of the log file knows output was dropped before it. */
export const LOG_CUT_MARKER_PREFIX = "[pi-subagents] log cut at ";

const BYTES_PER_KIB = 1024;

/** `64 MiB`, `1 KiB`: for the marker, the exit message and the docs. Whole binary units only; the limits are such. */
export function formatBinaryBytes(bytes: number): string {
	if (bytes >= BYTES_PER_KIB * BYTES_PER_KIB) return `${bytes / (BYTES_PER_KIB * BYTES_PER_KIB)} MiB`;

	return `${bytes / BYTES_PER_KIB} KiB`;
}

/**
 * Create the log at `logPath` exclusively, in append mode, and return its
 * descriptor; undefined when a file is already there (a resumed session in
 * a new process files its jobs in the same folder, and a log is never
 * reused). The caller closes the descriptor once the child holds it.
 */
export function openNewLog(logPath: string): number | undefined {
	try {
		return openSync(logPath, "ax");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") return undefined;

		throw error;
	}
}

/** The marker a cut leaves in the log; `cut` counts the cuts of this log so far, this one included. */
function cutMarker(limitBytes: number, cut: number): string {
	return `${LOG_CUT_MARKER_PREFIX}${formatBinaryBytes(limitBytes)}: earlier output was dropped (cut ${cut})\n`;
}

/**
 * Cut the log in place: drop everything written so far and leave the marker.
 * A line the writer puts out between the truncation and the marker lands
 * before the marker; the marker is near the cut, not always first.
 */
export function cutLog(logPath: string, limitBytes: number, cut: number): void {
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
	/** The cap holds while this is true: the job's shell, or a process it left behind in its group, may still write. */
	isWriterAlive: () => boolean;
	/** Called after each cut with the count of cuts so far. */
	onCut: (cut: number) => void;
}

/**
 * Cut the log whenever a check finds it past the limit, until the writer is
 * gone or the returned function is called. The timer is unreferenced: it
 * keeps no process alive. A log that is gone ends the watch.
 */
export function watchLogSize(logPath: string, watch: LogSizeWatch): () => void {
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

/** The end of a log: its last lines, and whether it has content before them. */
export interface LogTail {
	lines: string[];
	more: boolean;
}

/**
 * The last `lines` lines of a log, read from its last 64 KiB; `more` says
 * the log has content before them. A line the window cuts is left out.
 */
export function readLogTail(logPath: string, lines: number): LogTail {
	if (!existsSync(logPath)) return { lines: [], more: false };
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

	// The window starts inside a line: that line is cut, so it is dropped.
	if (start > 0) all.shift();

	return { lines: all.slice(-lines), more: start > 0 || all.length > lines };
}
