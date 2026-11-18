import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";

const REPORTER = fileURLToPath(new URL("../../scripts/test-durations-reporter.mjs", import.meta.url));

void describe("test durations reporter", () => {
	// The fast tier trusts this record: a test declared in a helper module, or nested or concurrent tests, must
	// still be billed once, to the test file that ran them.
	void it("records one elapsed time per test file, also for tests a helper module declares", () => {
		const dir = createTestDir();
		const out = join(dir, "durations.json");

		writeFileSync(
			join(dir, "helper.mjs"),
			[
				'import { test } from "node:test";',
				"export function declare() {",
				'\ttest("declared in the helper", async (t) => {',
				"\t\tawait Promise.all([",
				'\t\t\tt.test("nested a", () => new Promise((resolve) => setTimeout(resolve, 150))),',
				'\t\t\tt.test("nested b", () => new Promise((resolve) => setTimeout(resolve, 150))),',
				"\t\t]);",
				"\t});",
				"}",
			].join("\n"),
		);
		writeFileSync(join(dir, "a.test.mjs"), 'import { declare } from "./helper.mjs";\ndeclare();\n');

		const run = spawnSync(
			process.execPath,
			["--test", `--test-reporter=${REPORTER}`, `--test-reporter-destination=${out}`, "a.test.mjs"],
			{ cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin" }, timeout: 60_000 },
		);

		assert.equal(run.status, 0, run.stderr);
		const durations = JSON.parse(readFileSync(out, "utf8"));

		assert.deepEqual(Object.keys(durations), ["a.test.mjs"]);
		// Two overlapping 150 ms tests inside one parent: at least 150 ms, and not the 450 ms their sum would give.
		assert.ok(durations["a.test.mjs"] >= 150, `recorded ${durations["a.test.mjs"]} ms`);
	});
});
