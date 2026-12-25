// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./index.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { envWithoutSubagentIdentity } from "./env.ts";

const ENV_MODULE = new URL("./env.ts", import.meta.url).href;

const PROBE = `await import(${JSON.stringify(ENV_MODULE)});
console.log("keys=" + Object.keys(process.env).filter((key) => /^(PI|HC|HERDR)_/.test(key)).sort().join(","));
console.log("root=" + (process.env.PI_SUBAGENT_CACHE_DIR ?? ""));`;

function probeLine(stdout: string, prefix: string) {
	const line = stdout.split("\n").find((entry) => entry.startsWith(prefix));
	assert.ok(line !== undefined, `the probe prints ${prefix}: ${stdout}`);

	return line.slice(prefix.length);
}

void describe("test environment baseline", () => {
	void it("drops inherited PI_ and HC_ variables and files the cache in a private temp root", () => {
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", PROBE], {
			encoding: "utf8",
			env: {
				...process.env,
				HC_TERMINAL_ID: "inherited-terminal",
				HERDR_APP_HOME: "/nonexistent/herdr-app",
				HERDR_PANE_ID: "inherited-pane",
				PI_SUBAGENT_CACHE_DIR: "/nonexistent/cache",
				PI_CODING_AGENT_DIR: "/nonexistent/agent",
				PI_ORCHESTRATOR_MODE: "1",
				PI_SUBAGENT_MESSAGE_TO: "nobody",
				PI_SUBAGENT_TRACE_LOG: "/nonexistent/trace.log",
			},
		});

		assert.equal(result.status, 0, result.stderr);
		assert.equal(
			probeLine(result.stdout, "keys="),
			"HERDR_APP_HOME,PI_JOB_LOG_TEMP_ROOT,PI_SUBAGENT_CACHE_DIR,PI_SUBAGENT_SHELL_READY_DELAY_MS",
		);
		const cacheRoot = probeLine(result.stdout, "root=");
		assert.ok(
			cacheRoot.startsWith(join(tmpdir(), "pi-subagents-test-cache-")),
			`the cache root lies under the temp dir: ${cacheRoot}`,
		);
		assert.equal(existsSync(cacheRoot), false, "the private cache root is removed when the process exits");
	});

	void it("gives a test the cache root even when a later-registered afterEach deleted it", () => {
		const probe = `await import(${JSON.stringify(ENV_MODULE)});
const { afterEach, test } = await import("node:test");
afterEach(() => { delete process.env.PI_SUBAGENT_CACHE_DIR; });
test("first", () => {});
test("second", () => { console.log("second=" + (process.env.PI_SUBAGENT_CACHE_DIR ?? "")); });`;

		const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8" });

		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.ok(probeLine(result.stdout, "second=").startsWith(join(tmpdir(), "pi-subagents-test-cache-")));
	});

	void it("gives a process a test starts no subagent identity, but the private cache root", () => {
		const env = envWithoutSubagentIdentity({
			PATH: "/bin",
			PI_SUBAGENT_NAME: "inherited-child",
			PI_SUBAGENT_SESSION: "/tmp/inherited.jsonl",
			PI_SUBAGENT_CACHE_DIR: "/tmp/private-cache",
		});

		assert.deepEqual(env, { PATH: "/bin", PI_SUBAGENT_CACHE_DIR: "/tmp/private-cache" });
	});
});
