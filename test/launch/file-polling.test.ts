import {
	assert,
	createTestDir,
	describe,
	hasNonWhitespace,
	it,
	join,
	readNonEmptyFileEventually,
	sleep,
	writeFileSync,
} from "../support/index.ts";

void describe("readNonEmptyFileEventually", () => {
	void it("waits for a file that does not exist yet", async () => {
		const file = join(createTestDir(), "late.log");
		const write = sleep(30).then(() => writeFileSync(file, "ready\n"));

		assert.equal(await readNonEmptyFileEventually(file), "ready\n");
		await write;
	});

	void it("treats an empty file as not ready by default", async () => {
		const file = join(createTestDir(), "partial.log");
		writeFileSync(file, "");
		const write = sleep(30).then(() => writeFileSync(file, "done"));

		assert.equal(await readNonEmptyFileEventually(file), "done");
		await write;
	});

	void it("accepts whitespace by default but not with hasNonWhitespace", async () => {
		const file = join(createTestDir(), "blank.log");
		writeFileSync(file, "\n");

		assert.equal(await readNonEmptyFileEventually(file), "\n");

		const write = sleep(30).then(() => writeFileSync(file, "\nfinal\n"));

		assert.equal(await readNonEmptyFileEventually(file, hasNonWhitespace), "\nfinal\n");
		await write;
	});

	void it("keeps polling until the custom predicate accepts the text", async () => {
		const file = join(createTestDir(), "predicate.log");
		writeFileSync(file, "A=1");
		const write = sleep(30).then(() => writeFileSync(file, "A=1\nB=2"));

		assert.equal(await readNonEmptyFileEventually(file, (text) => text.includes("B=")), "A=1\nB=2");
		await write;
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
