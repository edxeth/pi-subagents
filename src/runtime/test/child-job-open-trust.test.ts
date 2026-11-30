import { chmodSync, linkSync, mkdirSync, openSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import type { ChildJob } from "../../session/child-state-sidecar.ts";
import { openJobPage } from "../child-job-open.ts";
import { closeJobLog, openJobLog, readLogBytes } from "../job-log-file.ts";
import { getArtifactStorageRoot } from "../../artifact-storage.ts";
import { jobLogTempRoot, shortSessionName } from "../job-log-folders.ts";
import { childJobLogPlace } from "../job-log-place.ts";
import { assert, createTestDir, describe, it, writeFileSync } from "../../../test/support/index.ts";
import { childJobLogPath, writeChildJobLog } from "../../../test/support/observation-sessions.ts";

let sessions = 0;

function freshSession() {
	sessions++;

	return `/tmp/sessions/2026-11-29T10-00-00-000Z_builder-${sessions}.jsonl`;
}

function job(logPath: string) {
	return { id: "j-3f2a", command: "make", state: "running", startedAt: 0, logPath } satisfies ChildJob;
}

async function open(sessionFile: string, logPath: string, number = "j-3f2a") {
	return openJobPage(
		{ who: "abc", label: "builder [abc]", name: "builder", sessionFile, jobs: [job(logPath)], now: 10_000 },
		{ number, cursor: undefined, pattern: undefined, context: 0 },
		16_384,
		{},
	);
}

function text(result: Awaited<ReturnType<typeof open>>) {
	return result.kind === "ok" ? result.lines.join("\n") : result.message;
}

function privateFile() {
	const path = join(createTestDir(), "private.txt");
	writeFileSync(path, "PRIVATE_SENTINEL\n");

	return path;
}

void describe("a job log is read only from the observed child's own job-log folder (job review F1, F12)", () => {
	void it("refuses the same job id in another session's folder, unread (F1)", async () => {
		const session = freshSession();
		const foreign = writeChildJobLog("/tmp/sessions/other-session.jsonl", "j-3f2a", "OTHER_SESSION\n");
		const result = await open(session, foreign);

		assert.equal(result.kind, "error");
		assert.match(text(result), /is not a job log path of this child/);
		assert.doesNotMatch(text(result), /OTHER_SESSION\n/);
	});

	void it("reads a child's log in an ended top-level session's folder as removed when that session ended", async () => {
		const session = freshSession();
		const name = basename(session, ".jsonl");
		const result = await open(session, join(jobLogTempRoot(), "0ld5e551", name, "j-3f2a.log"));

		assert.equal(result.kind, "ok");
		assert.match(
			text(result),
			/output: its log is gone: job logs live in the temp folder and are removed when their top-level session ends/,
		);
	});

	void it("refuses the same layout outside the job log root, unread", async () => {
		const session = freshSession();
		const outside = join(createTestDir(), "01a22dc9", basename(session, ".jsonl"), "j-3f2a.log");

		mkdirSync(dirname(outside), { recursive: true });
		writeFileSync(outside, "OUTSIDE_SENTINEL\n");
		const result = await open(session, outside);

		assert.equal(result.kind, "error");
		assert.doesNotMatch(text(result), /OUTSIDE_SENTINEL/);
	});

	void it("refuses a log of this child's own path read on behalf of another child (F1)", async () => {
		const session = freshSession();
		const own = writeChildJobLog(session, "j-3f2a", "BUILDER_ONLY\n");
		const result = await open("/tmp/sessions/2026-11-29T10-00-00-000Z_other.jsonl", own);

		assert.equal(result.kind, "error");
	});

	void it("does not follow a symbolic link at the job log's path (F1)", async () => {
		const session = freshSession();
		const path = childJobLogPath(session, "j-3f2a");
		mkdirSync(dirname(path), { recursive: true });
		symlinkSync(privateFile(), path);
		const result = await open(session, path);

		assert.doesNotMatch(text(result), /PRIVATE_SENTINEL/);
		assert.match(text(result), /output: log unavailable: it is a symbolic link/);
	});

	void it("does not read through a symbolic link in place of the job-log folder (F1)", async () => {
		const session = freshSession();
		const path = childJobLogPath(session, "j-3f2a");
		const elsewhere = join(createTestDir(), "background-command");
		mkdirSync(elsewhere);
		writeFileSync(join(elsewhere, "j-3f2a.log"), "PRIVATE_SENTINEL\n");
		mkdirSync(dirname(dirname(path)), { recursive: true });
		symlinkSync(elsewhere, dirname(path));
		const result = await open(session, path);

		assert.doesNotMatch(text(result), /PRIVATE_SENTINEL/);
		assert.match(text(result), /log unavailable: its folder is reached through a symbolic link/);
	});

	void it("does not read a hard link to another file (F1)", async () => {
		const session = freshSession();
		const path = childJobLogPath(session, "j-3f2a");
		mkdirSync(dirname(path), { recursive: true });
		linkSync(privateFile(), path);
		const result = await open(session, path);

		assert.doesNotMatch(text(result), /PRIVATE_SENTINEL/);
		assert.match(text(result), /log unavailable: it has 2 hard links/);
	});

	void it("refuses a job id that is a path, and a path that climbs out of the folder (F1)", async () => {
		const session = freshSession();
		const path = writeChildJobLog(session, "j-3f2a", "x\n");

		assert.equal((await open(session, path, "../j-3f2a")).kind, "error");
		assert.equal((await open(session, `${dirname(path)}/../${basename(dirname(path))}/j-3f2a.log`)).kind, "error");
	});

	void it("a folder at the log's path is an unavailable log, not a throw (F12)", async () => {
		const session = freshSession();
		const path = childJobLogPath(session, "j-3f2a");
		mkdirSync(path, { recursive: true });
		const result = await open(session, path);

		assert.equal(result.kind, "ok");
		assert.match(text(result), /output: log unavailable: it is a folder/);
	});

	void it("an unreadable log is an unavailable log, not a throw (F12)", async (t) => {
		const session = freshSession();

		if (process.getuid?.() === 0) return t.skip("root reads any file");
		const path = writeChildJobLog(session, "j-3f2a", "secret\n");
		chmodSync(path, 0o000);
		t.after(() => rmSync(path, { force: true }));
		const result = await open(session, path);

		assert.equal(result.kind, "ok");
		assert.match(text(result), /output: log unavailable: permission denied/);
	});

	void it("refuses a log whose folder was swapped for a link to another session's folder just before the open (closure F1)", () => {
		const session = freshSession();
		const path = writeChildJobLog(session, "j-3f2a", "CHILD\n");
		const foreign = writeChildJobLog("/tmp/sessions/foreign-session.jsonl", "j-3f2a", "FOREIGN_SENTINEL\n");
		const place = childJobLogPlace(session, job(path));

		assert.equal(place.kind, "ok");

		if (place.kind !== "ok") return;

		const swapThenOpen = (file: string, flags: number) => {
			renameSync(dirname(path), `${dirname(path)}-saved`);
			symlinkSync(dirname(foreign), dirname(path));

			return openSync(file, flags);
		};

		const opened = openJobLog(place.log, swapThenOpen);

		if (opened.kind === "ok") {
			const read = readLogBytes(opened.log, 0, 64).toString();
			closeJobLog(opened.log);
			assert.fail(`the swapped folder's log was opened: ${read}`);
		}

		assert.deepEqual(opened, { kind: "unavailable", reason: "it was moved or replaced while it was opened" });
	});

	void it("refuses a log replaced by another file just after the open (closure F1)", () => {
		const session = freshSession();
		const path = writeChildJobLog(session, "j-3f2a", "FIRST\n");
		const place = childJobLogPlace(session, job(path));

		assert.equal(place.kind, "ok");

		if (place.kind !== "ok") return;

		const openThenReplace = (file: string, flags: number) => {
			const fd = openSync(file, flags);
			writeFileSync(`${path}.new`, "SECOND\n");
			renameSync(`${path}.new`, path);

			return fd;
		};

		assert.deepEqual(openJobLog(place.log, openThenReplace), {
			kind: "unavailable",
			reason: "it was moved or replaced while it was opened",
		});
	});

	void it("reads a log that a child started before the update kept in its session id's folder (closure F14)", async () => {
		const sessionFile = join(createTestDir(), "2026-11-29T10-00-00-000Z_legacy.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "0b7f-legacy-id", cwd: "/work" })}\n`,
		);
		const legacy = writeChildJobLog("/tmp/sessions/0b7f-legacy-id.jsonl", "j-3f2a", "BEFORE_RELOAD\n");
		const current = writeChildJobLog(sessionFile, "j-3f2a", "AFTER_RELOAD\n");

		assert.match(text(await open(sessionFile, legacy)), /BEFORE_RELOAD/);
		assert.match(text(await open(sessionFile, current)), /AFTER_RELOAD/);
	});

	void it("refuses a session id folder that the child's session file does not name (closure F14)", async () => {
		const sessionFile = join(createTestDir(), "2026-11-29T10-00-00-000Z_legacy.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "0b7f-legacy-id", cwd: "/work" })}\n`,
		);
		const other = writeChildJobLog("/tmp/sessions/9c1e-other-id.jsonl", "j-3f2a", "OTHER_SESSION\n");
		const result = await open(sessionFile, other);

		assert.equal(result.kind, "error");
		assert.doesNotMatch(text(result), /OTHER_SESSION\n/);
	});

	void it("reads, without writing there, a log a child of the build before the temp folder kept in the artifact layout (round 3 F14)", async () => {
		const session = freshSession();
		const name = basename(session, ".jsonl");
		const former = join(getArtifactStorageRoot(), "project", "artifacts", name, "background-command", "j-3f2a.log");

		mkdirSync(dirname(former), { recursive: true });
		writeFileSync(former, "FORMER_LAYOUT\n");

		assert.match(text(await open(session, former)), /FORMER_LAYOUT/);
	});

	void it("refuses an artifact-layout path that is not the child's own former job log (round 3 F14)", async () => {
		const session = freshSession();
		const name = basename(session, ".jsonl");
		const root = getArtifactStorageRoot();

		const refused = [
			join(root, "project", "artifacts", "other-child", "background-command", "j-3f2a.log"),
			join(root, "project", "artifacts", name, "background-commands", "j-3f2a.log"),
			join(root, "project", "notes", name, "background-command", "j-3f2a.log"),
			join(root, "project", "artifacts", name, "background-command", "j-0001.log"),
			join(root, "project", "artifacts", name, "x", "background-command", "j-3f2a.log"),
		];

		for (const path of refused) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "NOT_THIS_CHILDS\n");
			assert.equal(childJobLogPlace(session, job(path)).kind, "refused", path);
		}
	});

	void it("reads a log a child that outlived its top-level folder keeps in a session folder of its own (round 3 F13)", async () => {
		const sessionFile = join(createTestDir(), "2026-11-29T10-00-00-000Z_survivor.jsonl");
		const id = "01a22dc9-0000-7000-8000-00000000beef";

		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id, cwd: "/work" })}\n`);
		const own = join(jobLogTempRoot(), `${shortSessionName(id)}-5e1f0a`, "j-3f2a-0123456789abcdef.log");

		mkdirSync(dirname(own), { recursive: true, mode: 0o700 });
		writeFileSync(own, "OWN_FOLDER\n");

		assert.match(text(await open(sessionFile, own)), /OWN_FOLDER/);
		const foreign = join(jobLogTempRoot(), "9c1e0000-5e1f0a", "j-3f2a-0123456789abcdef.log");

		assert.equal(childJobLogPlace(sessionFile, job(foreign)).kind, "refused");
	});

	void it("a named pipe at the log's path is refused without waiting for a writer (F12)", async () => {
		const session = freshSession();
		const path = childJobLogPath(session, "j-3f2a");
		mkdirSync(dirname(path), { recursive: true });
		assert.equal(spawnSync("mkfifo", [path]).status, 0);
		const result = await open(session, path);

		assert.match(text(result), /output: log unavailable: it is not a regular file/);
	});
});
