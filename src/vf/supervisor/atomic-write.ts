import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

/**
 * Atomic file write: temp file in the same directory, fsync, rename over the
 * destination, then fsync the directory so the rename itself survives a
 * crash. Readers only ever see the old or the new file, never a partial one.
 */
export function atomicWriteFileSync(path: string, data: string): void {
	const tmp = join(dirname(path), `.${basenameOf(path)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
	const fd = openSync(tmp, "wx");

	try {
		writeSync(fd, data);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}

	try {
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Best effort cleanup; the rename failure is the reported error.
		}

		throw error;
	}

	syncDirBestEffort(dirname(path));
}

function basenameOf(path: string): string {
	const parts = path.split(/[\\/]/);

	return parts[parts.length - 1] || "file";
}

function syncDirBestEffort(dir: string): void {
	try {
		const fd = openSync(dir, "r");

		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Directory fsync is not supported everywhere (some filesystems, some
		// platforms); the rename is already durable on those that matter.
	}
}
