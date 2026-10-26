import fs, { existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import { getTranscriptExportsRoot } from "../../src/artifact-storage.ts";
import { cleanupNoSessionSessionFile } from "../../src/launch/prep.ts";
import {
	pruneTranscriptExports,
	removeObserverTranscriptExports,
	TRANSCRIPT_EXPORT_MAX_AGE_MS,
	TRANSCRIPT_EXPORTS_MAX_BYTES,
	transcriptExportPath,
} from "../../src/runtime/transcript-export-lifetime.ts";
import { writeTranscriptExport } from "../../src/session/transcript-export.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../support/index.ts";
import { ObservationSession } from "../support/observation-sessions.ts";

const NOW = Date.parse("2026-10-26T12:00:00.000Z");

const HOUR = 3_600_000;

let savedRoot: string | undefined;

/** A private artifact storage root for one test; returns the transcript exports root of a project in it. */
function useArtifactRoot() {
	savedRoot = process.env.PI_ARTIFACT_PROJECT_ROOT;
	const storage = createTestDir();
	process.env.PI_ARTIFACT_PROJECT_ROOT = storage;
	const project = join(storage, "app");
	mkdirSync(join(project, ".git"), { recursive: true });

	return { storage, project, exportsRoot: getTranscriptExportsRoot(project) };
}

afterEach(() => {
	if (savedRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
	else process.env.PI_ARTIFACT_PROJECT_ROOT = savedRoot;
	savedRoot = undefined;
});

/** Write an export-sized file `ageMs` old. */
function writeAged(path: string, bytes: number, ageMs: number): string {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, "x".repeat(bytes));
	const at = (NOW - ageMs) / 1000;
	utimesSync(path, at, at);

	return path;
}

/**
 * Run `interleaved` once, just before the first `fs.<step>` call on a path
 * inside `dir`, while `body` runs: another session acting between two steps
 * of an export being written.
 */
function between<T>(step: "writeFileSync" | "renameSync", dir: string, interleaved: () => void, body: () => T): T {
	let pending = true;
	const { renameSync, writeFileSync: writeFile } = fs;

	const interleaveBefore = (path: fs.PathOrFileDescriptor) => {
		if (pending && String(path).startsWith(dir)) {
			pending = false;
			interleaved();
		}
	};

	const hooked =
		step === "writeFileSync"
			? mock.method(fs, "writeFileSync", (...args: Parameters<typeof writeFile>) => {
					interleaveBefore(args[0]);
					writeFile(...args);
				})
			: mock.method(fs, "renameSync", (...args: Parameters<typeof renameSync>) => {
					interleaveBefore(args[0]);
					renameSync(...args);
				});

	syncBuiltinESMExports();

	try {
		const value = body();
		assert.equal(pending, false, `no ${step} ran inside ${dir}`);

		return value;
	} finally {
		hooked.mock.restore();
		syncBuiltinESMExports();
	}
}

/** A child session file with one prompt, for an export to be written from. */
function childSession(): string {
	const sessionFile = join(createTestDir(), "child.jsonl");
	const session = new ObservationSession();
	session.user("Find the auth bug.");
	session.write(sessionFile);

	return sessionFile;
}

void describe("transcript export files", () => {
	void it("files each export under the artifact storage root, per observing session, named after the child", () => {
		const { storage, project, exportsRoot } = useArtifactRoot();

		assert.equal(exportsRoot, join(storage, "app", "transcript-exports"));
		const path = transcriptExportPath(project, "observer-1", { id: "a1b2", name: "auth scout/1" }, NOW);

		assert.equal(join(path, ".."), join(exportsRoot, "observer-1"));
		assert.match(
			path.slice(join(exportsRoot, "observer-1").length + 1),
			/^auth_scout_1-a1b2-20261026T120000000Z-[0-9a-f]{6}\.jsonl$/,
		);
		assert.notEqual(path, transcriptExportPath(project, "observer-1", { id: "a1b2", name: "auth scout/1" }, NOW));
	});

	void it("removes one observing session's exports at its end and leaves the others", () => {
		const { project, exportsRoot } = useArtifactRoot();
		const mine = writeAged(transcriptExportPath(project, "mine", { id: "c1", name: "c" }, NOW), 10, 0);
		const theirs = writeAged(transcriptExportPath(project, "theirs", { id: "c1", name: "c" }, NOW), 10, 0);

		removeObserverTranscriptExports(project, "mine");

		assert.equal(existsSync(mine), false);
		assert.equal(existsSync(join(exportsRoot, "mine")), false, "the empty folder goes too");
		assert.equal(existsSync(theirs), true);
		removeObserverTranscriptExports(project, "never-exported");
	});

	void it("removes exports older than a day and the oldest beyond the size bound, never the new one", () => {
		const { exportsRoot } = useArtifactRoot();
		const old = writeAged(join(exportsRoot, "s1", "old.jsonl"), 10, TRANSCRIPT_EXPORT_MAX_AGE_MS + 1);
		const staleTemp = writeAged(join(exportsRoot, "s1", "half.jsonl.tmp-99"), 10, TRANSCRIPT_EXPORT_MAX_AGE_MS + 1);
		const day = writeAged(join(exportsRoot, "s1", "day.jsonl"), 10, TRANSCRIPT_EXPORT_MAX_AGE_MS - HOUR);
		const older = writeAged(join(exportsRoot, "s2", "older.jsonl"), 400, 3 * HOUR);
		const newer = writeAged(join(exportsRoot, "s2", "newer.jsonl"), 400, 2 * HOUR);
		const fresh = writeAged(join(exportsRoot, "s3", "fresh.jsonl"), 400, 0);

		pruneTranscriptExports(exportsRoot, NOW, { keep: fresh });
		assert.deepEqual(
			[old, staleTemp, day, older, newer, fresh].map((path) => existsSync(path)),
			[false, false, true, true, true, true],
			"over a day old: removed",
		);

		// 1210 bytes left: the oldest go first until the rest fits in 810.
		pruneTranscriptExports(exportsRoot, NOW, { keep: fresh, maxBytes: 810 });
		assert.deepEqual(
			[day, older, newer, fresh].map((path) => existsSync(path)),
			[false, false, true, true],
			"over the size bound: oldest first",
		);

		// The export just written fits the bound by itself: the others go to make room for it.
		pruneTranscriptExports(exportsRoot, NOW, { keep: fresh, maxBytes: 400 });
		assert.deepEqual(
			[newer, fresh].map((path) => existsSync(path)),
			[false, true],
			"the export just written stays, the others go",
		);
		assert.equal(
			existsSync(join(exportsRoot, "s2")),
			true,
			"another observer's emptied folder stays: that session may be about to write into it",
		);
	});

	void it("leaves another observer's empty folder that an export is about to be written into", () => {
		const { project, exportsRoot } = useArtifactRoot();
		const path = transcriptExportPath(project, "observer-b", { id: "c1", name: "c" }, NOW);
		const source = { sessionFile: childSession(), child: { id: "c1", name: "c", agent: "scout" } };

		// Observer B has created its folder; observer A prunes before B writes the temporary file.
		const result = between(
			"writeFileSync",
			join(path, ".."),
			() => pruneTranscriptExports(exportsRoot, Date.now()),
			() => writeTranscriptExport(source, path, NOW, TRANSCRIPT_EXPORTS_MAX_BYTES),
		);

		assert.equal(result.kind, "ok");
		assert.equal(existsSync(path), true);
	});

	void it("never evicts an export still being written to fit the size bound", () => {
		const { project, exportsRoot } = useArtifactRoot();
		const exportA = transcriptExportPath(project, "observer-a", { id: "c1", name: "c" }, NOW);
		mkdirSync(join(exportA, ".."), { recursive: true });
		writeFileSync(exportA, "x".repeat(100));
		const path = transcriptExportPath(project, "observer-b", { id: "c2", name: "c" }, NOW);
		const source = { sessionFile: childSession(), child: { id: "c2", name: "c", agent: "scout" } };

		// B has written its temporary file; A, whose new export fills the bound, prunes before B renames it.
		const result = between(
			"renameSync",
			join(path, ".."),
			() => pruneTranscriptExports(exportsRoot, Date.now(), { keep: exportA, maxBytes: 100 }),
			() => writeTranscriptExport(source, path, NOW, TRANSCRIPT_EXPORTS_MAX_BYTES),
		);

		assert.equal(result.kind, "ok");
		assert.deepEqual([existsSync(path), existsSync(exportA)], [true, true]);
	});

	void it("bounds exports to a day and 64 MiB per project by default", () => {
		assert.equal(TRANSCRIPT_EXPORT_MAX_AGE_MS, 24 * HOUR);
		assert.equal(TRANSCRIPT_EXPORTS_MAX_BYTES, 64 * 1024 * 1024);
	});

	void it("touches nothing but export files, even a worktree root placed among them", () => {
		const { project, exportsRoot } = useArtifactRoot();
		// A worktree root set inside the exports folder (`<root>/<repository key>/<child id>`).
		const worktree = join(exportsRoot, "repo-key", "c00000000001");
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n");
		const tracked = writeAged(join(worktree, "notes.jsonl"), 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);
		const loose = writeAged(join(exportsRoot, "repo-key", "readme.md"), 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);
		const top = writeAged(join(exportsRoot, "top.jsonl"), 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);

		pruneTranscriptExports(exportsRoot, NOW, { maxBytes: 0 });
		removeObserverTranscriptExports(project, "repo-key");

		assert.deepEqual(
			[tracked, loose, top, join(worktree, ".git")].map((path) => existsSync(path)),
			[true, true, true, true],
		);
		assert.deepEqual(readdirSync(join(exportsRoot, "repo-key")).toSorted(), ["c00000000001", "readme.md"]);
	});

	void it("does not collide with the no-session cleanup", () => {
		const { project, exportsRoot } = useArtifactRoot();
		// A no-session child's temporary session path and the state file beside it.
		const sessions = join(createTestDir(), "pi-subagents", "sessions");
		const sessionFile = writeAged(join(sessions, "20261026_c1.jsonl"), 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);
		const state = writeAged(`${sessionFile}.state`, 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);
		const exported = writeAged(transcriptExportPath(project, "observer", { id: "c1", name: "c" }, NOW), 10, 0);

		cleanupNoSessionSessionFile({ noSession: true, sessionFile });
		assert.equal(existsSync(sessionFile), false, "the no-session cleanup removed the temporary session file");
		assert.equal(existsSync(exported), true, "and left the export alone");

		writeFileSync(sessionFile, "{}\n");
		pruneTranscriptExports(exportsRoot, NOW, { maxBytes: 0 });
		removeObserverTranscriptExports(project, "observer");
		assert.equal(existsSync(exported), false);
		assert.deepEqual([existsSync(sessionFile), existsSync(state)], [true, true]);
		assert.equal(statSync(sessions).isDirectory(), true);
	});
});
