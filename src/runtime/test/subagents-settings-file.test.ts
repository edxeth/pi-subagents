import { chmodSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { readSubagentsSettings, writeSubagentsSettings } from "../subagents-settings-file.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";

function snapshot(dir: string) {
	const read = readSubagentsSettings(dir);

	assert.ok(read.ok, read.ok ? "" : read.error);

	return read;
}

void describe("pi-subagents.json writes keep the file the operator has", () => {
	void it("writes the file a snapshot was read from, so a symlink pointed elsewhere since never gets that snapshot", () => {
		const dir = createTestDir();
		const first = join(createTestDir(), "first.json");
		const second = join(createTestDir(), "second.json");
		const link = join(dir, "pi-subagents.json");

		writeFileSync(first, JSON.stringify({ from: "first" }));
		writeFileSync(second, JSON.stringify({ from: "second" }));
		symlinkSync(first, link);
		const read = snapshot(dir);

		unlinkSync(link);
		symlinkSync(second, link);
		assert.equal(writeSubagentsSettings(read, { ...read.data, added: true }).ok, true);

		assert.deepEqual(JSON.parse(readFileSync(first, "utf8")), { from: "first", added: true });
		assert.deepEqual(JSON.parse(readFileSync(second, "utf8")), { from: "second" }, "the other file is untouched");
	});

	void it("keeps the permission bits of an existing file and gives a new file 0600", () => {
		const dir = createTestDir();
		const file = join(dir, "pi-subagents.json");

		writeFileSync(file, "{}");
		chmodSync(file, 0o640);
		assert.equal(writeSubagentsSettings(snapshot(dir), { a: 1 }).ok, true);
		assert.equal(statSync(file).mode & 0o777, 0o640);

		const fresh = join(createTestDir(), "agent");

		assert.equal(writeSubagentsSettings(snapshot(fresh), { a: 1 }).ok, true);
		assert.equal(statSync(join(fresh, "pi-subagents.json")).mode & 0o777, 0o600);
	});

	void it("refuses to replace a file the operator made read-only, and leaves it as it is", (t) => {
		if (process.getuid?.() === 0) {
			t.skip("root may write a read-only file");

			return;
		}

		const dir = createTestDir();
		const file = join(dir, "pi-subagents.json");

		writeFileSync(file, '{"kept":true}');
		chmodSync(file, 0o444);
		const written = writeSubagentsSettings(snapshot(dir), { kept: false });

		assert.equal(written.ok, false);
		assert.equal(readFileSync(file, "utf8"), '{"kept":true}');
		assert.equal(statSync(file).mode & 0o777, 0o444);
	});
});
