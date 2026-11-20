import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { deleteRemovedRecords } from "../records-removal.ts";
import { assert, createTestDir, join } from "../../../test/support/index.ts";

const MOVED = `c00000000067.${"c".repeat(32)}`;

function outsideWithRecord() {
	const outside = createTestDir();
	writeFileSync(join(outside, "record.json"), "sentinel\n");

	return outside;
}

void describe("deleting moved records folders", () => {
	void it("never deletes through a symlinked moved folder and lists it instead", async () => {
		const commonDir = createTestDir();
		const outside = outsideWithRecord();
		const removed = join(commonDir, "pi-subagents-removed");
		mkdirSync(removed);
		symlinkSync(outside, join(removed, MOVED));

		const unfinished = await deleteRemovedRecords(commonDir);

		assert.equal(readFileSync(join(outside, "record.json"), "utf8"), "sentinel\n");
		assert.deepEqual(
			unfinished.map((item) => item.path),
			[join(removed, MOVED)],
		);
	});

	void it("never deletes through a symlinked moved-records root and lists the root instead", async () => {
		const commonDir = createTestDir();
		const outside = createTestDir();
		const linkedMoved = join(outside, MOVED);
		mkdirSync(linkedMoved);
		writeFileSync(join(linkedMoved, "record.json"), "sentinel\n");
		const removed = join(commonDir, "pi-subagents-removed");
		symlinkSync(outside, removed);

		const unfinished = await deleteRemovedRecords(commonDir);

		assert.equal(readFileSync(join(linkedMoved, "record.json"), "utf8"), "sentinel\n");
		assert.deepEqual(
			unfinished.map((item) => item.path),
			[removed],
		);
		rmSync(removed);
	});
});
