import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

const CHUNK_BYTES = 1 << 20;

const CHECK_BYTES = 4096;

const NEWLINE = 0x0a;

// WARNING: hold offsets only, never an unfinished line's bytes: a child can stop midway through a long entry and idle.
export interface AppendedLinesCursor {
	ino: number;
	mtimeMs: number;
	scannedTo: number;
	unfinishedLineStart: number;
	head: Buffer;
	tail: Buffer;
}

export interface AppendedLinesReader {
	onRestart(): void;
	onLine(line: string): void;
}

function readAt(fd: number, position: number, length: number) {
	const bytes = Buffer.alloc(length);
	let got = 0;

	while (got < length) {
		const read = readSync(fd, bytes, got, length - got, position + got);

		if (read === 0) break;
		got += read;
	}

	return bytes.subarray(0, got);
}

function unchanged(path: string, cursor: AppendedLinesCursor) {
	const { ino, size, mtimeMs } = statSync(path);

	return ino === cursor.ino && size === cursor.scannedTo && mtimeMs === cursor.mtimeMs;
}

// WARNING: Pi only appends to a transcript, so a file that changed without growing was rewritten; a grown file is checked by samples only.
function grewFrom(fd: number, ino: number, size: number, cursor: AppendedLinesCursor) {
	if (ino !== cursor.ino || size <= cursor.scannedTo) return false;

	return (
		readAt(fd, 0, cursor.head.length).equals(cursor.head) &&
		readAt(fd, cursor.scannedTo - cursor.tail.length, cursor.tail.length).equals(cursor.tail)
	);
}

function readSpan(fd: number, path: string, start: number, end: number) {
	const bytes = readAt(fd, start, end - start);

	if (bytes.length !== end - start) {
		throw new Error(
			`Reading ${path}: bytes ${start}-${end} ended after ${bytes.length} bytes; the file shrank while it was read`,
		);
	}

	return bytes;
}

// WARNING: a line counts once its newline is written; a file that shrank, was replaced, changed without growing, or whose first bytes or bytes before the cursor changed starts over after onRestart.
export function readAppendedLines(
	path: string,
	cursor: AppendedLinesCursor | undefined,
	reader: AppendedLinesReader,
	chunkBytes = CHUNK_BYTES,
) {
	if (cursor && unchanged(path, cursor)) return cursor;
	const fd = openSync(path, "r");

	try {
		const { ino, size, mtimeMs } = fstatSync(fd);
		const resumes = cursor !== undefined && grewFrom(fd, ino, size, cursor);

		if (!resumes) reader.onRestart();
		let position = resumes ? cursor.scannedTo : 0;
		let lineStart = resumes ? cursor.unfinishedLineStart : 0;

		while (position < size) {
			const chunkStart = position;
			const chunk = readAt(fd, position, Math.min(chunkBytes, size - position));

			if (chunk.length === 0) break;
			position += chunk.length;

			for (let end = chunk.indexOf(NEWLINE); end >= 0; end = chunk.indexOf(NEWLINE, end + 1)) {
				const lineEnd = chunkStart + end;

				const line =
					lineStart >= chunkStart
						? chunk.subarray(lineStart - chunkStart, end)
						: readSpan(fd, path, lineStart, lineEnd);

				reader.onLine(line.toString("utf8"));
				lineStart = lineEnd + 1;
			}
		}

		return {
			ino,
			mtimeMs,
			scannedTo: position,
			unfinishedLineStart: lineStart,
			head: readAt(fd, 0, Math.min(CHECK_BYTES, position)),
			tail: readAt(fd, Math.max(0, position - CHECK_BYTES), Math.min(CHECK_BYTES, position)),
		} satisfies AppendedLinesCursor;
	} finally {
		closeSync(fd);
	}
}
