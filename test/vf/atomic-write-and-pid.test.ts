import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { assert, createTestDir } from "../support/index.ts";
import { atomicWriteFileSync } from "../../src/vf/supervisor/atomic-write.ts";
import { isPidAlive } from "../../src/runtime/pid-liveness.ts";

void describe("atomic file write", () => {
	void it("atomic writes leave no temp files behind", () => {
		const dir = createTestDir();
		const path = join(dir, "f.json");
		atomicWriteFileSync(path, '{"a":1}');
		atomicWriteFileSync(path, '{"a":2}');
		assert.equal(readFileSync(path, "utf8"), '{"a":2}');
		assert.deepEqual(readdirSync(dir), ["f.json"]);
	});

	void it("reports a rename failure and cleans its temp file when the target cannot be replaced", () => {
		const dir = createTestDir();
		const blocked = join(dir, "blocked.json");
		mkdirSync(blocked);
		writeFileSync(join(blocked, "occupant"), "a directory cannot be renamed over");

		assert.throws(() => atomicWriteFileSync(blocked, "{}"), /rename|is a directory|EISDIR|ENOTEMPTY|EPERM/i);
		assert.deepEqual(readdirSync(dir), ["blocked.json"], "no temp file may survive the failure");
	});

	void it("treats an unfyncable directory as best-effort instead of failing the write", () => {
		const dir = createTestDir();

		// Write+execute without read: the post-rename directory fsync cannot open the
		// directory for reading, which only platforms/filesystems without directory
		// fsync normally hit.
		chmodSync(dir, 0o300);

		try {
			atomicWriteFileSync(join(dir, "f.json"), '{"a":1}');
			assert.equal(readFileSync(join(dir, "f.json"), "utf8"), '{"a":1}', "the write must still land");
		} finally {
			chmodSync(dir, 0o700);
		}
	});
});

void describe("pid liveness", () => {
	void it("reports pid -1 as dead even though the kill(-1, 0) probe succeeds", () => {
		// kill(-1, 0) probes permission across the caller's processes and
		// typically succeeds; only the non-positive guard keeps -1 dead.
		assert.equal(isPidAlive(-1), false);
	});

	void it("reports pid 1 as alive (EPERM means the process exists)", () => {
		assert.equal(isPidAlive(1), true);
	});
});
