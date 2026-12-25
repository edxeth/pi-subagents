import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { getProjectCacheDir } from "../cache-paths.ts";
import { fileNameSegment } from "../text/file-name-segment.ts";

export const TRANSCRIPT_EXPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const TRANSCRIPT_EXPORTS_MAX_BYTES = 64 * 1024 * 1024;

const EXPORT_FILE = /\.jsonl(?:\.tmp-\d+)?$/;

const TEMPORARY_FILE = /\.tmp-\d+$/;

export function getTranscriptExportsRoot(cwd: string) {
	return join(getProjectCacheDir(cwd), "transcript-exports");
}

function observerDir(cwd: string, observerSessionId: string) {
	return join(getTranscriptExportsRoot(cwd), fileNameSegment(observerSessionId));
}

export function transcriptExportPath(
	cwd: string,
	observerSessionId: string,
	child: { id: string; name: string },
	now: number,
) {
	const stamp = new Date(now).toISOString().replace(/[-:.]/g, "");
	const file = `${fileNameSegment(child.name)}-${fileNameSegment(child.id)}-${stamp}-${randomBytes(3).toString("hex")}.jsonl`;

	return join(observerDir(cwd, observerSessionId), file);
}

interface ExportFile {
	path: string;
	size: number;
	mtimeMs: number;
}

function exportFilesIn(dir: string) {
	let names: string[];

	try {
		names = readdirSync(dir);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];

		throw error;
	}

	return names.flatMap((name) => {
		if (!EXPORT_FILE.test(name)) return [];
		const path = join(dir, name);
		const stats = lstatSync(path, { throwIfNoEntry: false });

		return stats?.isFile() ? [{ path, size: stats.size, mtimeMs: stats.mtimeMs }] : [];
	});
}

function observerDirs(root: string) {
	let names: string[];

	try {
		names = readdirSync(root);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];

		throw error;
	}

	return names
		.map((name) => join(root, name))
		.filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory());
}

function removeIfEmpty(dir: string) {
	try {
		rmdirSync(dir);
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOTEMPTY" || error.code === "ENOENT")) return;

		throw error;
	}
}

export function removeObserverTranscriptExports(cwd: string, observerSessionId: string) {
	const dir = observerDir(cwd, observerSessionId);

	for (const file of exportFilesIn(dir)) rmSync(file.path, { force: true });
	removeIfEmpty(dir);
}

export function pruneTranscriptExports(root: string, now: number, keep?: string) {
	const dirs = observerDirs(root);
	const kept: ExportFile[] = [];

	for (const file of dirs.flatMap((dir) => exportFilesIn(dir))) {
		if (file.path !== keep && now - file.mtimeMs > TRANSCRIPT_EXPORT_MAX_AGE_MS) rmSync(file.path, { force: true });
		else kept.push(file);
	}

	const finished = kept.filter((file) => !TEMPORARY_FILE.test(file.path));
	let total = finished.reduce((sum, file) => sum + file.size, 0);

	for (const file of finished.toSorted((a, b) => a.mtimeMs - b.mtimeMs)) {
		if (total <= TRANSCRIPT_EXPORTS_MAX_BYTES) break;

		if (file.path === keep) continue;
		rmSync(file.path, { force: true });
		total -= file.size;
	}
}
