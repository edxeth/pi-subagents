import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

export function atomicWriteFileSync(path: string, data: string) {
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
		} catch {}

		throw error;
	}

	syncDirBestEffort(dirname(path));
}

function basenameOf(path: string) {
	const parts = path.split(/[\\/]/);

	return parts[parts.length - 1] || "file";
}

function syncDirBestEffort(dir: string) {
	try {
		const fd = openSync(dir, "r");

		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {}
}
