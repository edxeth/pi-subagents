import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export async function replaceFileDurably(path: string, temporary: string, text: string) {
	const handle = await open(temporary, "wx");

	try {
		try {
			await handle.writeFile(text, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}

		await rename(temporary, path);
	} catch (error) {
		await unlink(temporary);
		throw error;
	}
}

export function replaceFileDurablySync(path: string, text: string) {
	const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
	const fd = openSync(temporary, "wx");

	try {
		writeSync(fd, text);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}

	try {
		renameSync(temporary, path);
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {}

		throw error;
	}

	syncDirBestEffort(dirname(path));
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
