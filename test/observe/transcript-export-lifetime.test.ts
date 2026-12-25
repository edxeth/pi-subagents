import {
	existsSync,
	mkdirSync,
	type PathOrFileDescriptor,
	readdirSync,
	renameSync,
	statSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { getTranscriptExportsRoot } from "../../src/cache-paths.ts";
import { cleanupNoSessionSessionFile } from "../../src/launch/prep.ts";
import {
	pruneTranscriptExports,
	removeObserverTranscriptExports,
	TRANSCRIPT_EXPORT_MAX_AGE_MS,
	TRANSCRIPT_EXPORTS_MAX_BYTES,
	transcriptExportPath,
} from "../../src/observe/transcript-export-lifetime.ts";
import { writeTranscriptExport } from "../../src/observe/transcript-export.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";
import { ObservationSession } from "../support/observation-sessions.ts";

const NOW = Date.parse("2026-10-26T12:00:00.000Z");

const HOUR = 3_600_000;

const MIB = 1024 * 1024;

function useArtifactRoot() {
	const storage = createTestDir();
	process.env.PI_SUBAGENT_CACHE_DIR = storage;
	const project = join(storage, "app");
	mkdirSync(join(project, ".git"), { recursive: true });

	return { storage, project, exportsRoot: getTranscriptExportsRoot(project) };
}

function writeAged(path: string, bytes: number, ageMs: number) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, "");
	truncateSync(path, bytes);
	const at = (NOW - ageMs) / 1000;
	utimesSync(path, at, at);

	return path;
}

function between<T>(
	step: "writeFileSync" | "renameSync",
	dir: string,
	interleaved: () => void,
	body: (files: { writeFileSync: typeof writeFileSync; renameSync: typeof renameSync }) => T,
) {
	let pending = true;

	const interleaveBefore = (path: PathOrFileDescriptor) => {
		if (pending && String(path).startsWith(dir)) {
			pending = false;
			interleaved();
		}
	};

	const files = {
		writeFileSync: ((...args: Parameters<typeof writeFileSync>) => {
			if (step === "writeFileSync") interleaveBefore(args[0]);
			writeFileSync(...args);
		}) satisfies typeof writeFileSync,
		renameSync: ((...args: Parameters<typeof renameSync>) => {
			if (step === "renameSync") interleaveBefore(args[0]);
			renameSync(...args);
		}) satisfies typeof renameSync,
	};

	const value = body(files);
	assert.equal(pending, false, `no ${step} ran inside ${dir}`);

	return value;
}

function childSession() {
	const sessionFile = join(createTestDir(), "child.jsonl");
	const session = new ObservationSession();
	session.user("Find the auth bug.");
	session.write(sessionFile);

	return sessionFile;
}

void describe("transcript export files", () => {
	void it("files each export under the artifact storage root, per observing session, named after the child", () => {
		const { storage, project, exportsRoot } = useArtifactRoot();

		assert.equal(exportsRoot, join(storage, "projects", "app", "transcript-exports"));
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
		const older = writeAged(join(exportsRoot, "s2", "older.jsonl"), 20 * MIB, 3 * HOUR);
		const newer = writeAged(join(exportsRoot, "s2", "newer.jsonl"), 20 * MIB, 2 * HOUR);
		const fresh = writeAged(join(exportsRoot, "s3", "fresh.jsonl"), 20 * MIB, 0);

		pruneTranscriptExports(exportsRoot, NOW, fresh);
		assert.deepEqual(
			[old, staleTemp, day, older, newer, fresh].map((path) => existsSync(path)),
			[false, false, true, true, true, true],
			"over a day old: removed",
		);

		writeAged(fresh, TRANSCRIPT_EXPORTS_MAX_BYTES - 20 * MIB, 0);
		pruneTranscriptExports(exportsRoot, NOW, fresh);
		assert.deepEqual(
			[day, older, newer, fresh].map((path) => existsSync(path)),
			[false, false, true, true],
			"over the size bound: oldest first",
		);

		writeAged(fresh, TRANSCRIPT_EXPORTS_MAX_BYTES + 1, 0);
		pruneTranscriptExports(exportsRoot, NOW, fresh);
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

		const result = between(
			"writeFileSync",
			join(path, ".."),
			() => pruneTranscriptExports(exportsRoot, Date.now()),
			(files) => writeTranscriptExport(source, path, NOW, TRANSCRIPT_EXPORTS_MAX_BYTES, files),
		);

		assert.equal(result.kind, "ok");
		assert.equal(existsSync(path), true);
	});

	void it("never evicts an export still being written to fit the size bound", () => {
		const { project, exportsRoot } = useArtifactRoot();
		const exportA = transcriptExportPath(project, "observer-a", { id: "c1", name: "c" }, NOW);
		writeAged(exportA, TRANSCRIPT_EXPORTS_MAX_BYTES, 0);
		const path = transcriptExportPath(project, "observer-b", { id: "c2", name: "c" }, NOW);
		const source = { sessionFile: childSession(), child: { id: "c2", name: "c", agent: "scout" } };

		const result = between(
			"renameSync",
			join(path, ".."),
			() => pruneTranscriptExports(exportsRoot, Date.now(), exportA),
			(files) => writeTranscriptExport(source, path, NOW, TRANSCRIPT_EXPORTS_MAX_BYTES, files),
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
		const worktree = join(exportsRoot, "repo-key", "c00000000001");
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n");
		const tracked = writeAged(join(worktree, "notes.jsonl"), 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);
		const loose = writeAged(join(exportsRoot, "repo-key", "readme.md"), 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);
		const top = writeAged(join(exportsRoot, "top.jsonl"), 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);

		pruneTranscriptExports(exportsRoot, NOW);
		removeObserverTranscriptExports(project, "repo-key");

		assert.deepEqual(
			[tracked, loose, top, join(worktree, ".git")].map((path) => existsSync(path)),
			[true, true, true, true],
		);
		assert.deepEqual(readdirSync(join(exportsRoot, "repo-key")).toSorted(), ["c00000000001", "readme.md"]);
	});

	void it("does not collide with the no-session cleanup", () => {
		const { project, exportsRoot } = useArtifactRoot();
		const sessions = join(createTestDir(), "pi-subagents", "sessions");
		const sessionFile = writeAged(join(sessions, "20261026_c1.jsonl"), 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);
		const state = writeAged(`${sessionFile}.state`, 10, 2 * TRANSCRIPT_EXPORT_MAX_AGE_MS);
		const exported = writeAged(transcriptExportPath(project, "observer", { id: "c1", name: "c" }, NOW), 10, 0);

		cleanupNoSessionSessionFile({ noSession: true, sessionFile });
		assert.equal(existsSync(sessionFile), false, "the no-session cleanup removed the temporary session file");
		assert.equal(existsSync(exported), true, "and left the export alone");

		writeFileSync(sessionFile, "{}\n");
		pruneTranscriptExports(exportsRoot, NOW);
		removeObserverTranscriptExports(project, "observer");
		assert.equal(existsSync(exported), false);
		assert.deepEqual([existsSync(sessionFile), existsSync(state)], [true, true]);
		assert.equal(statSync(sessions).isDirectory(), true);
	});
});
