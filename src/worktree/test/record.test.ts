import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { describe, it } from "node:test";
import { describeCheckout } from "../paths.ts";
import {
	acquireClaim,
	readChildIdentity,
	readRecord,
	recordsFolder,
	removeChildIdentity,
	removeRecordsFolder,
	writeChildIdentity,
	writeRecord,
} from "../record.ts";
import { createCommittedRepository, gitOut, isolateGitForSuite } from "../../../test/support/git-repository.ts";
import {
	assertChildWorktreeError,
	assertSentinelIntact,
	CHILD_ID,
	freshFolder,
	HEX_A,
	HEX_B,
	liveClaimant,
	outsideSentinelFolder,
	sampleRecord,
} from "../../../test/support/worktree-records.ts";
import { assert, createTestDir, join } from "../../../test/support/index.ts";

void describe("worktree records folder", () => {
	isolateGitForSuite();

	void it("is the same absolute folder under the Git common dir from the main checkout and a linked worktree", async () => {
		const base = createTestDir();
		const repo = createCommittedRepository(join(base, "repo"));
		const linked = join(base, "linked");
		gitOut(repo, ["worktree", "add", "--quiet", "-b", "other", linked]);

		const fromMain = recordsFolder((await describeCheckout(repo)).commonDir, CHILD_ID);
		const fromLinked = recordsFolder((await describeCheckout(linked)).commonDir, CHILD_ID);

		assert.equal(fromMain, join(realpathSync(repo), ".git", "pi-subagents", CHILD_ID));
		assert.equal(fromLinked, fromMain);
	});

	void it("refuses a relative common dir and a child id that is not one plain path segment", () => {
		assert.throws(() => recordsFolder(".git", CHILD_ID), /absolute/);

		for (const childId of ["", ".", "..", "a/b", "../escape"]) {
			assert.throws(() => recordsFolder("/repo/.git", childId), /child id/, childId);
		}
	});
});

void describe("worktree record and child identity", () => {
	void it("writes record.json into a new folder and reads it back", async () => {
		const folder = freshFolder();

		const record = sampleRecord({
			owner: { kind: "vf-run", runId: "run-1", runDir: "/runs/run-1" },
			lastCaptureCommit: "b".repeat(40),
			state: "captured",
		});

		await writeRecord(folder, record);

		assert.deepEqual(await readRecord(folder), record);
		assert.deepEqual(readdirSync(folder), ["record.json"], "no temporary file stays behind");
	});

	void it("never lets a reader see a partial record while the owner rewrites it", async () => {
		const folder = freshFolder();
		// Several of Node's 512 KiB write chunks: a write in place yields between chunks, so a reader would see it half done.
		const padding = "x".repeat(2 * 1024 * 1024);
		const recordNumber = (n: number) => sampleRecord({ agent: `writer-${n}-${padding}` });
		const rewrites = 20;

		await writeRecord(folder, recordNumber(0));
		const writes = { done: false };
		let reads = 0;

		const writer = (async () => {
			for (let n = 1; n <= rewrites; n += 1) {
				// oxlint-disable-next-line eslint/no-await-in-loop -- Rewrites are sequential, as one owner writes.
				await writeRecord(folder, recordNumber(n));
			}

			writes.done = true;
		})();

		const reader = async () => {
			while (!writes.done) {
				// oxlint-disable-next-line eslint/no-await-in-loop -- The reader loops while the writer runs.
				const record = await readRecord(folder);
				const n = Number(record.agent.split("-")[1]);

				assert.deepEqual(record, recordNumber(n));
				reads += 1;
			}
		};

		await Promise.all([writer, reader(), reader()]);

		assert.ok(reads > 0, "the readers must have read during the rewrites");
		assert.deepEqual(await readRecord(folder), recordNumber(rewrites));
	});

	void it("fails closed with malformed-record naming the file for a missing, invalid, or mistyped record", async () => {
		const folder = freshFolder();
		const file = join(folder, "record.json");

		await assert.rejects(readRecord(folder), (error: Error) =>
			assertChildWorktreeError(error, "malformed-record", file),
		);
		mkdirSync(folder, { recursive: true });

		for (const text of [
			"",
			"{ not json",
			"null",
			// JSON.stringify drops a key whose value is undefined: a record without an owner.
			JSON.stringify({ ...sampleRecord(), owner: undefined }),
			JSON.stringify({ ...sampleRecord(), state: "paused" }),
			JSON.stringify({ ...sampleRecord(), lastCaptureCommit: 7 }),
			JSON.stringify({ ...sampleRecord(), owner: { kind: "vf-run", runId: "run-1" } }),
			JSON.stringify({ ...sampleRecord(), branch: "" }),
		]) {
			writeFileSync(file, text);
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each malformed text is one independent case.
			await assert.rejects(readRecord(folder), (error: Error) =>
				assertChildWorktreeError(error, "malformed-record", file),
			);
		}
	});

	void it("keeps only the latest child identity and reads null before the child wrote one", async () => {
		const folder = freshFolder();
		await writeRecord(folder, sampleRecord());

		assert.equal(await readChildIdentity(folder), null);

		await writeChildIdentity(folder, { pid: 111, pgid: 110 });
		await writeChildIdentity(folder, { pid: 222, pgid: 222 });

		assert.deepEqual(await readChildIdentity(folder), { pid: 222, pgid: 222 });
		assert.deepEqual(JSON.parse(readFileSync(join(folder, "child.json"), "utf8")), { pid: 222, pgid: 222 });
		assert.deepEqual(readdirSync(folder).toSorted(), ["child.json", "record.json"]);
	});

	void it("removes only child.json for the claim holder, and accepts a folder without one", async () => {
		const folder = freshFolder();
		await writeRecord(folder, sampleRecord());
		await writeChildIdentity(folder, { pid: 111, pgid: 110 });

		await removeChildIdentity(folder);

		assert.equal(await readChildIdentity(folder), null);
		assert.deepEqual(readdirSync(folder), ["record.json"], "the record stays");
		await removeChildIdentity(folder);
		await assert.rejects(removeChildIdentity("relative/folder"), /absolute/);
	});

	void it("refuses to write a record or an identity that a reader would reject, and leaves no file behind", async () => {
		const folder = freshFolder();

		await assert.rejects(writeRecord(folder, sampleRecord({ branch: "" })), /invalid worktree record/);
		assert.equal(existsSync(folder), false);

		await writeRecord(folder, sampleRecord());

		for (const identity of [
			{ pid: 0, pgid: 1 },
			{ pid: 1, pgid: -1 },
			{ pid: 1.5, pgid: 1 },
		]) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each identity is one independent case.
			await assert.rejects(writeChildIdentity(folder, identity), /positive integer PID and process group/);
		}

		assert.deepEqual(readdirSync(folder), ["record.json"]);
	});

	void it("removes its temporary file when the final rename fails", async () => {
		const folder = freshFolder();
		// A non-empty folder where record.json belongs makes the rename fail.
		mkdirSync(join(folder, "record.json"), { recursive: true });
		writeFileSync(join(folder, "record.json", "keep"), "");

		await assert.rejects(writeRecord(folder, sampleRecord()));
		assert.deepEqual(readdirSync(folder), ["record.json"]);
	});

	void it("fails closed for a malformed child.json and never creates a missing records folder", async () => {
		const folder = freshFolder();

		await assert.rejects(writeChildIdentity(folder, { pid: 111, pgid: 111 }));
		assert.equal(existsSync(folder), false, "the child must not create the records folder");

		mkdirSync(folder, { recursive: true });
		const file = join(folder, "child.json");

		for (const text of ["{", JSON.stringify({ pid: 111 }), JSON.stringify({ pid: 0, pgid: 1 })]) {
			writeFileSync(file, text);
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each malformed text is one independent case.
			await assert.rejects(readChildIdentity(folder), (error: Error) =>
				assertChildWorktreeError(error, "malformed-record", file),
			);
		}

		// An unreadable child.json (here a folder) is not "absent".
		rmSync(file);
		mkdirSync(file);
		await assert.rejects(readChildIdentity(folder), (error: Error) =>
			assertChildWorktreeError(error, "malformed-record", file),
		);
	});
});

void describe("worktree records folder removal", () => {
	void it("removes the record, the child identity, the claim, and the folder", async () => {
		const folder = freshFolder();
		await writeRecord(folder, sampleRecord());
		await writeChildIdentity(folder, { pid: 111, pgid: 111 });
		await acquireClaim(folder, liveClaimant());

		await removeRecordsFolder(folder);

		assert.equal(existsSync(folder), false);
	});

	void it("refuses while a takeover/ folder exists and keeps every file", async () => {
		const folder = freshFolder();
		await writeRecord(folder, sampleRecord());
		await acquireClaim(folder, liveClaimant());
		const takeover = join(folder, "takeover");
		mkdirSync(takeover);

		await assert.rejects(removeRecordsFolder(folder), (error: Error) =>
			assertChildWorktreeError(error, "claim-unreadable", takeover),
		);
		assert.deepEqual(readdirSync(folder).toSorted(), ["claim", "record.json", "takeover"]);
	});

	void it("refuses a folder that holds a file it does not own, names the folder, and deletes nothing", async () => {
		const folder = freshFolder();
		await writeRecord(folder, sampleRecord());
		await acquireClaim(folder, liveClaimant());
		writeFileSync(join(folder, "notes.txt"), "user file\n");

		await assert.rejects(removeRecordsFolder(folder), (error: Error) => {
			assert.ok(error.message.includes(folder), error.message);
			assert.ok(error.message.includes("notes.txt"), error.message);

			return true;
		});
		assert.deepEqual(readdirSync(folder).toSorted(), ["claim", "notes.txt", "record.json"]);
		assert.equal(readFileSync(join(folder, "notes.txt"), "utf8"), "user file\n");
	});

	void it("refuses, deleting nothing, a symlink named like an owned claim folder", async () => {
		for (const name of [`stale.${HEX_A}`, `claim.${HEX_A}.tmp`, `released.${HEX_A}`, "claim"]) {
			const folder = freshFolder();
			const outside = outsideSentinelFolder(folder);
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each link name is one independent case.
			await writeRecord(folder, sampleRecord());
			symlinkSync(outside, join(folder, name));
			const before = readdirSync(folder).toSorted();

			// oxlint-disable-next-line eslint/no-await-in-loop -- Each link name is one independent case.
			await assert.rejects(removeRecordsFolder(folder), (error: Error) => {
				assert.ok(error.message.includes(name), `${name}: ${error.message}`);

				return true;
			});
			assertSentinelIntact(outside, name);
			assert.deepEqual(readdirSync(folder).toSorted(), before, name);
			assert.equal(lstatSync(join(folder, name)).isSymbolicLink(), true, name);
		}
	});

	void it("refuses, deleting nothing, a symlinked owner.json or temporary file inside an owned claim folder", async () => {
		for (const inner of ["owner.json", `owner.json.${HEX_B}.tmp`]) {
			const folder = freshFolder();
			const outside = outsideSentinelFolder(folder);
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each inner name is one independent case.
			await writeRecord(folder, sampleRecord());
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each inner name is one independent case.
			await acquireClaim(folder, liveClaimant());
			mkdirSync(join(folder, `stale.${HEX_A}`));
			symlinkSync(join(outside, "owner.json"), join(folder, `stale.${HEX_A}`, inner));

			// oxlint-disable-next-line eslint/no-await-in-loop -- Each inner name is one independent case.
			await assert.rejects(removeRecordsFolder(folder), (error: Error) => {
				assert.ok(error.message.includes(join(`stale.${HEX_A}`, inner)), `${inner}: ${error.message}`);

				return true;
			});
			assertSentinelIntact(outside, inner);
			assert.deepEqual(readdirSync(folder).toSorted(), ["claim", "record.json", `stale.${HEX_A}`], inner);
			assert.deepEqual(readdirSync(join(folder, `stale.${HEX_A}`)), [inner], inner);
			assert.deepEqual(readdirSync(join(folder, "claim")), ["owner.json"], inner);
		}
	});

	void it("also removes the temporary and moved-aside files a crash can leave", async () => {
		const folder = freshFolder();
		await writeRecord(folder, sampleRecord());
		writeFileSync(join(folder, `record.json.${HEX_A}.tmp`), "{");
		writeFileSync(join(folder, `child.json.${HEX_A}.tmp`), "{");

		for (const leftover of [`claim.${HEX_A}.tmp`, `stale.${HEX_A}`, `released.${HEX_A}`]) {
			mkdirSync(join(folder, leftover));
			writeFileSync(join(folder, leftover, "owner.json"), "{}");
		}

		await removeRecordsFolder(folder);

		assert.equal(existsSync(folder), false);
	});

	void it("removes a claim creation that a crash interrupted inside its owner-file write", async () => {
		const folder = freshFolder();
		await writeRecord(folder, sampleRecord());
		await acquireClaim(folder, liveClaimant());
		// Interrupted before the owner file's rename: only its temporary file exists.
		mkdirSync(join(folder, `claim.${HEX_A}.tmp`));
		writeFileSync(join(folder, `claim.${HEX_A}.tmp`, `owner.json.${HEX_B}.tmp`), '{"pid":');
		// An earlier write completed and a later one was interrupted: both files exist.
		mkdirSync(join(folder, `claim.${HEX_B}.tmp`));
		writeFileSync(join(folder, `claim.${HEX_B}.tmp`, "owner.json"), "{}");
		writeFileSync(join(folder, `claim.${HEX_B}.tmp`, `owner.json.${HEX_A}.tmp`), "{");

		await removeRecordsFolder(folder);

		assert.equal(existsSync(folder), false);
	});

	void it("refuses, deleting nothing, when an owned claim folder holds a file it did not write", async () => {
		for (const foreign of ["notes.txt", "owner.json.1234.tmp"]) {
			const folder = freshFolder();
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each foreign name is one independent case.
			await writeRecord(folder, sampleRecord());
			mkdirSync(join(folder, `stale.${HEX_A}`));
			writeFileSync(join(folder, `stale.${HEX_A}`, "owner.json"), "{}");
			writeFileSync(join(folder, `stale.${HEX_A}`, foreign), "user file\n");

			// oxlint-disable-next-line eslint/no-await-in-loop -- Each foreign name is one independent case.
			await assert.rejects(removeRecordsFolder(folder), (error: Error) => {
				assert.ok(error.message.includes(folder), error.message);
				assert.ok(error.message.includes(foreign), error.message);

				return true;
			});
			assert.deepEqual(readdirSync(folder).toSorted(), ["record.json", `stale.${HEX_A}`], foreign);
			assert.deepEqual(
				readdirSync(join(folder, `stale.${HEX_A}`)).toSorted(),
				[foreign, "owner.json"].toSorted(),
				foreign,
			);
		}
	});
});
