import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

const CHUNK_BYTES = 1 << 20;

const CHECK_BYTES = 4096;

const NEWLINE = 0x0a;

export interface AppendedLinesCursor {
	ino: number;
	mtimeMs: number;
	read: number;
	head: Buffer;
	tail: Buffer;
	partial: Buffer[];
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

	return ino === cursor.ino && size === cursor.read && mtimeMs === cursor.mtimeMs;
}

function prefixSurvived(fd: number, size: number, cursor: AppendedLinesCursor) {
	if (size < cursor.read) return false;

	return (
		readAt(fd, 0, cursor.head.length).equals(cursor.head) &&
		readAt(fd, cursor.read - cursor.tail.length, cursor.tail.length).equals(cursor.tail)
	);
}

// WARNING: a line counts once its newline is written; a file that shrank, was replaced, or whose first bytes or bytes before the cursor changed starts over after onRestart.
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
		const resumes = cursor !== undefined && cursor.ino === ino && prefixSurvived(fd, size, cursor);

		if (!resumes) reader.onRestart();
		let position = resumes ? cursor.read : 0;
		let partial = resumes ? cursor.partial : [];

		while (position < size) {
			const chunk = readAt(fd, position, Math.min(chunkBytes, size - position));

			if (chunk.length === 0) break;
			position += chunk.length;
			let start = 0;

			for (let end = chunk.indexOf(NEWLINE); end >= 0; end = chunk.indexOf(NEWLINE, start)) {
				const piece = chunk.subarray(start, end);
				const line = partial.length > 0 ? Buffer.concat([...partial, piece]) : piece;
				partial = [];
				reader.onLine(line.toString("utf8"));
				start = end + 1;
			}

			if (start < chunk.length) partial = [...partial, Buffer.from(chunk.subarray(start))];
		}

		return {
			ino,
			mtimeMs,
			read: position,
			head: readAt(fd, 0, Math.min(CHECK_BYTES, position)),
			tail: readAt(fd, Math.max(0, position - CHECK_BYTES), Math.min(CHECK_BYTES, position)),
			partial,
		} satisfies AppendedLinesCursor;
	} finally {
		closeSync(fd);
	}
}
