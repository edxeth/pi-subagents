import {
	assert,
	createTestDir,
	describe,
	hasNonWhitespace,
	it,
	join,
	readNonEmptyFileEventually,
	writeFileSync,
} from "../support/index.ts";

void describe("readNonEmptyFileEventually", () => {
	void it("waits for a file that does not exist yet", async () => {
		const file = join(createTestDir(), "late.log");
		const reading = readNonEmptyFileEventually(file);
		writeFileSync(file, "ready\n");

		assert.equal(await reading, "ready\n");
	});

	void it("treats an empty file as not ready by default", async () => {
		const file = join(createTestDir(), "partial.log");
		writeFileSync(file, "");
		const reading = readNonEmptyFileEventually(file);
		writeFileSync(file, "done");

		assert.equal(await reading, "done");
	});

	void it("accepts whitespace by default but not with hasNonWhitespace", async () => {
		const file = join(createTestDir(), "blank.log");
		writeFileSync(file, "\n");

		assert.equal(await readNonEmptyFileEventually(file), "\n");

		const reading = readNonEmptyFileEventually(file, hasNonWhitespace);
		writeFileSync(file, "\nfinal\n");

		assert.equal(await reading, "\nfinal\n");
	});

	void it("keeps polling until the custom predicate accepts the text", async () => {
		const file = join(createTestDir(), "predicate.log");
		writeFileSync(file, "A=1");
		const reading = readNonEmptyFileEventually(file, (text) => text.includes("B="));
		writeFileSync(file, "A=1\nB=2");

		assert.equal(await reading, "A=1\nB=2");
	});

	void it("throws with the last content when the file never becomes ready", async () => {
		const file = join(createTestDir(), "never.log");
		writeFileSync(file, "  \n");

		await assert.rejects(
			readNonEmptyFileEventually(file, hasNonWhitespace),
			/Timed out waiting for .*never\.log; last content:   \n/,
		);
	});
});
