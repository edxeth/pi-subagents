import { mkdirSync } from "node:fs";
import { findOnPath } from "../runtime-probe.ts";
import { assert, createTestDir, it, join, writeExecutable, writeFileSync } from "../../../test/support/index.ts";

void it("finds a program on PATH, skipping folders where it is missing or not executable", () => {
	const root = createTestDir();
	const [missing, plain, runnable] = ["missing", "plain", "runnable"].map((name) => join(root, name));
	mkdirSync(plain);
	mkdirSync(runnable);
	writeFileSync(join(plain, "herdr-core"), "");
	writeExecutable(runnable, "herdr-core", "#!/bin/sh\n");

	process.env.PATH = `${missing}::${plain}:${runnable}`;
	assert.equal(findOnPath("herdr-core"), join(runnable, "herdr-core"));
	process.env.PATH = `${missing}:${plain}`;
	assert.equal(findOnPath("herdr-core"), undefined);
	delete process.env.PATH;
	assert.equal(findOnPath("herdr-core"), undefined);
});
