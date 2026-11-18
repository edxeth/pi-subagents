import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { getTranscriptExportsRoot } from "../artifact-storage.ts";

export const TRANSCRIPT_EXPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const TRANSCRIPT_EXPORTS_MAX_BYTES = 64 * 1024 * 1024;

const EXPORT_FILE = /\.jsonl(?:\.tmp-\d+)?$/;

const TEMPORARY_FILE = /\.tmp-\d+$/;

function segment(text: string) {
	return text.replace(/[^A-Za-z0-9._-]/g, "_");
}

function observerDir(cwd: string, observerSessionId: string) {
	return join(getTranscriptExportsRoot(cwd), segment(observerSessionId));
}

export function transcriptExportPath(
	cwd: string,
	observerSessionId: string,
	child: { id: string; name: string },
	now: number,
) {
	const stamp = new Date(now).toISOString().replace(/[-:.]/g, "");
	const file = `${segment(child.name)}-${segment(child.id)}-${stamp}-${randomBytes(3).toString("hex")}.jsonl`;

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

export interface PruneOptions {
	keep?: string;
	maxAgeMs?: number;
	maxBytes?: number;
}

export function pruneTranscriptExports(root: string, now: number, options: PruneOptions = {}) {
	const maxAgeMs = options.maxAgeMs ?? TRANSCRIPT_EXPORT_MAX_AGE_MS;
	const maxBytes = options.maxBytes ?? TRANSCRIPT_EXPORTS_MAX_BYTES;
	const dirs = observerDirs(root);
	const kept: ExportFile[] = [];

	for (const file of dirs.flatMap((dir) => exportFilesIn(dir))) {
		if (file.path !== options.keep && now - file.mtimeMs > maxAgeMs) rmSync(file.path, { force: true });
		else kept.push(file);
	}

	const finished = kept.filter((file) => !TEMPORARY_FILE.test(file.path));
	let total = finished.reduce((sum, file) => sum + file.size, 0);

	for (const file of finished.toSorted((a, b) => a.mtimeMs - b.mtimeMs)) {
		if (total <= maxBytes) break;

		if (file.path === options.keep) continue;
		rmSync(file.path, { force: true });
		total -= file.size;
	}
}
