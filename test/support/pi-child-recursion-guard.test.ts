// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./index.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

const PROBE = `await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)});
console.log("ran past the guard");`;

function runProbe(env: NodeJS.ProcessEnv) {
	const { status, stdout, stderr } = spawnSync(
		process.execPath,
		["--input-type=module", "-e", PROBE, "--", "-p", "--session", "/nonexistent"],
		{ encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...env } },
	);

	return { status, stdout, stderr };
}

void describe("test-child recursion guard", () => {
	void it("ends a test file that a test spawned as a pi child before the file runs, and no other process", () => {
		assert.deepEqual(runProbe({ PI_SUBAGENT_SESSION: "/nonexistent" }), { status: 0, stdout: "", stderr: "" });
		assert.match(runProbe({}).stdout, /^ran past the guard$/m);
	});
});
