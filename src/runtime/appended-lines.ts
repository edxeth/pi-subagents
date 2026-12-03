import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

const CHUNK_BYTES = 1 << 20;

const NEWLINE = 0x0a;

export interface AppendedLinesCursor {
	ino: number;
	offset: number;
}

export interface AppendedLinesReader {
	onRestart(): void;
	onLine(line: string): void;
}

function unchanged(path: string, cursor: AppendedLinesCursor) {
	const { ino, size } = statSync(path);

	return ino === cursor.ino && size === cursor.offset;
}

// WARNING: a line counts once its newline is written, and a file that shrank or was replaced starts over after onRestart.
export function readAppendedLines(path: string, cursor: AppendedLinesCursor | undefined, reader: AppendedLinesReader) {
	if (cursor && unchanged(path, cursor)) return cursor;
	const fd = openSync(path, "r");

	try {
		const { ino, size } = fstatSync(fd);
		const resumes = cursor !== undefined && cursor.ino === ino && cursor.offset <= size;

		if (!resumes) reader.onRestart();
		let consumed = resumes ? cursor.offset : 0;
		let carry = Buffer.alloc(0);
		let position = consumed;

		while (position < size) {
			const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - position));
			const read = readSync(fd, chunk, 0, chunk.length, position);

			if (read === 0) break;
			position += read;
			const bytes = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
			const end = bytes.lastIndexOf(NEWLINE);

			if (end < 0) {
				carry = bytes;
				continue;
			}

			for (const line of bytes.subarray(0, end).toString("utf8").split("\n")) reader.onLine(line);
			consumed += end + 1;
			carry = bytes.subarray(end + 1);
		}

		return { ino, offset: consumed } satisfies AppendedLinesCursor;
	} finally {
		closeSync(fd);
	}
}
