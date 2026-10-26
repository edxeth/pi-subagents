import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { getTranscriptExportsRoot } from "../artifact-storage.ts";

/** An export older than this is removed by the next prune. */
export const TRANSCRIPT_EXPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The finished exports of one project together stay under this size; the
 * oldest go first. A single export larger than this is not written.
 */
export const TRANSCRIPT_EXPORTS_MAX_BYTES = 64 * 1024 * 1024;

/** An export, or the temporary file of one being written (`<export>.tmp-<pid>`). */
const EXPORT_FILE = /\.jsonl(?:\.tmp-\d+)?$/;

/** The temporary file of an export still being written, or left behind by a writer that crashed. */
const TEMPORARY_FILE = /\.tmp-\d+$/;

/** One path segment of letters, digits, `.`, `_` and `-`. */
function segment(text: string): string {
	return text.replace(/[^A-Za-z0-9._-]/g, "_");
}

function observerDir(cwd: string, observerSessionId: string): string {
	return join(getTranscriptExportsRoot(cwd), segment(observerSessionId));
}

/**
 * A new export path for a child: `<exports root>/<observer session id>/<name>-<id>-<UTC time>-<random>.jsonl`.
 * Each export gets its own file, so a reader of an earlier export never sees it change.
 */
export function transcriptExportPath(
	cwd: string,
	observerSessionId: string,
	child: { id: string; name: string },
	now: number,
): string {
	const stamp = new Date(now).toISOString().replace(/[-:.]/g, "");
	const file = `${segment(child.name)}-${segment(child.id)}-${stamp}-${randomBytes(3).toString("hex")}.jsonl`;

	return join(observerDir(cwd, observerSessionId), file);
}

interface ExportFile {
	path: string;
	size: number;
	mtimeMs: number;
}

/** Plain export files directly in `dir`; anything else (folders, links, other files) is not ours. */
function exportFilesIn(dir: string): ExportFile[] {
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

/** Folders directly in the exports root, one per observing session. */
function observerDirs(root: string): string[] {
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

/** Remove `dir` when it is empty; a folder that still holds anything stays. */
function removeIfEmpty(dir: string): void {
	try {
		rmdirSync(dir);
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOTEMPTY" || error.code === "ENOENT")) return;

		throw error;
	}
}

/** Remove the exports an observing session wrote, at its end. Only export files are removed. */
export function removeObserverTranscriptExports(cwd: string, observerSessionId: string): void {
	const dir = observerDir(cwd, observerSessionId);

	for (const file of exportFilesIn(dir)) rmSync(file.path, { force: true });
	removeIfEmpty(dir);
}

export interface PruneOptions {
	/**
	 * The export just written: no bound removes it. It is no larger than the
	 * size bound, so removing the others is enough to fit.
	 */
	keep?: string;
	maxAgeMs?: number;
	maxBytes?: number;
}

/**
 * Bound a project's exports, across all observing sessions: remove export
 * files older than the age bound, then the oldest finished exports until the
 * finished rest fits in the size bound. Exports outlive their session only
 * when the session ended without a clean shutdown; this removes them.
 *
 * Other sessions write concurrently, so two things stay: a temporary file
 * (the writer is about to rename it; only the age bound removes one a crashed
 * writer left), and every observer folder, even an empty one (its session may
 * have just created it to write into). An observer removes its own folder at
 * its session end.
 */
export function pruneTranscriptExports(root: string, now: number, options: PruneOptions = {}): void {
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
