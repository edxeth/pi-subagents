// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./index.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const ENV_MODULE = new URL("./env.ts", import.meta.url).href;

// Loads the env harness in a fresh process, as a suite does, then prints the PI_/HC_ names it sees and the artifact root.
const PROBE = `await import(${JSON.stringify(ENV_MODULE)});
console.log("keys=" + Object.keys(process.env).filter((key) => /^(PI|HC)_/.test(key)).sort().join(","));
console.log("root=" + (process.env.PI_ARTIFACT_PROJECT_ROOT ?? ""));`;

function probeLine(stdout: string, prefix: string): string {
	const line = stdout.split("\n").find((entry) => entry.startsWith(prefix));
	assert.ok(line !== undefined, `the probe prints ${prefix}: ${stdout}`);

	return line.slice(prefix.length);
}

void describe("test environment baseline", () => {
	// Requirement: no inherited PI_*/HC_* value reaches a test, and artifacts never default to ~/.pi/history.
	void it("drops inherited PI_ and HC_ variables and files artifacts in a private temp root", () => {
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", PROBE], {
			encoding: "utf8",
			env: {
				...process.env,
				HC_TERMINAL_ID: "inherited-terminal",
				PI_ARTIFACT_PROJECT_ROOT: "/nonexistent/artifacts",
				PI_CODING_AGENT_DIR: "/nonexistent/agent",
				PI_ORCHESTRATOR_MODE: "1",
				PI_SUBAGENT_MESSAGE_TO: "nobody",
				PI_SUBAGENT_TRACE_LOG: "/nonexistent/trace.log",
			},
		});

		assert.equal(result.status, 0, result.stderr);
		assert.equal(probeLine(result.stdout, "keys="), "PI_ARTIFACT_PROJECT_ROOT");
		const artifactRoot = probeLine(result.stdout, "root=");
		assert.ok(
			artifactRoot.startsWith(join(tmpdir(), "pi-subagents-test-artifacts-")),
			`the artifact root lies under the temp dir: ${artifactRoot}`,
		);
		assert.equal(existsSync(artifactRoot), false, "the private artifact root is removed when the process exits");
	});

	// Regression: a suite's top-level afterEach that deletes the root ran after the restore and left every later
	// test of the process without one, so launches wrote into ~/.pi/history.
	void it("gives a test the artifact root even when a later-registered afterEach deleted it", () => {
		const probe = `await import(${JSON.stringify(ENV_MODULE)});
const { afterEach, test } = await import("node:test");
afterEach(() => { delete process.env.PI_ARTIFACT_PROJECT_ROOT; });
test("first", () => {});
test("second", () => { console.log("second=" + (process.env.PI_ARTIFACT_PROJECT_ROOT ?? "")); });`;

		const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8" });

		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.ok(probeLine(result.stdout, "second=").startsWith(join(tmpdir(), "pi-subagents-test-artifacts-")));
	});
});
