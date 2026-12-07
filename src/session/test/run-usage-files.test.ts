import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { newRunUsageFile, removeRunUsageFiles } from "../run-usage.ts";
import { afterEach, assert, createTestDir, describe, it, rmSync, writeFileSync } from "../../../test/support/index.ts";

const dirs: string[] = [];

function sessionDir() {
	const dir = createTestDir();
	dirs.push(dir);

	return dir;
}

void describe("the run usage report files of a session", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("removes every report of the session, also the single file of an older version, and nothing else", () => {
		const dir = sessionDir();
		const sessionFile = join(dir, "child.jsonl");
		const otherSession = join(dir, "child.jsonl2");
		writeFileSync(sessionFile, "");
		writeFileSync(`${sessionFile}.run-usage`, "{}");
		writeFileSync(newRunUsageFile(sessionFile), "{}");
		writeFileSync(newRunUsageFile(sessionFile), "{}");
		writeFileSync(`${sessionFile}.exit`, "{}");
		writeFileSync(newRunUsageFile(otherSession), "{}");

		removeRunUsageFiles(sessionFile);

		assert.deepEqual(
			readdirSync(dir)
				.filter((name) => !name.startsWith("child.jsonl2"))
				.toSorted(),
			["child.jsonl", "child.jsonl.exit"],
		);
		assert.equal(readdirSync(dir).filter((name) => name.startsWith("child.jsonl2.run-usage-")).length, 1);
	});

	void it("does nothing for a session whose folder is gone", () => {
		const dir = sessionDir();
		mkdirSync(join(dir, "kept"));

		removeRunUsageFiles(join(dir, "gone", "child.jsonl"));

		assert.equal(existsSync(join(dir, "kept")), true);
	});
});
