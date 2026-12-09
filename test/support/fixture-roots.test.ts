// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./index.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { describe, it } from "node:test";
import { envWithoutSubagentIdentity } from "./env.ts";
import { createTestDir, removeCreatedTestDir } from "./fixture-kit.ts";

const FIXTURE_KIT = new URL("./fixture-kit.ts", import.meta.url).href;

const ENV_MODULE = new URL("./env.ts", import.meta.url).href;

const TEST_DIR_ROOT = `const { createTestDir } = await import(${JSON.stringify(FIXTURE_KIT)});
const dir = createTestDir();`;

const CACHE_ROOT = `await import(${JSON.stringify(ENV_MODULE)});
const dir = process.env.PI_SUBAGENT_CACHE_DIR;`;

const PROBE_TIMEOUT_MS = 30_000;

async function signalProbe(signal: NodeJS.Signals, setup = "", root = TEST_DIR_ROOT) {
	const probe = `${root}
const { existsSync } = await import("node:fs");
${setup}
console.log("dir=" + dir);
setInterval(() => {}, 1000);`;

	const child = spawn(process.execPath, ["--input-type=module", "-e", probe], {
		env: envWithoutSubagentIdentity(),
		stdio: ["ignore", "pipe", "pipe"],
		timeout: PROBE_TIMEOUT_MS,
	});

	let stdout = "";
	let stderr = "";

	child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

	const closed = new Promise<[number | null, NodeJS.Signals | null]>((done) =>
		child.on("close", (code, endSignal) => done([code, endSignal])),
	);

	await new Promise<void>((ready) => {
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();

			if (stdout.includes("\n")) ready();
		});
		void closed.then(() => ready());
	});

	const dir = /^dir=(.*)$/m.exec(stdout)?.[1];
	assert.ok(dir, `the probe prints its root: ${stdout}${stderr}`);
	child.kill(signal);
	const [code, endSignal] = await closed;

	return { dir, code, endSignal, output: stdout + stderr };
}

void describe("fixture root cleanup", () => {
	void it("creates registered roots under the subagents-test prefix", () => {
		const root = createTestDir();

		try {
			assert.ok(existsSync(root));
			assert.match(basename(root), /^subagents-test-/);
		} finally {
			removeCreatedTestDir(root);
		}

		assert.equal(existsSync(root), false, "removeCreatedTestDir removes the named root");
	});

	void it("removes one named root without touching other created roots", () => {
		const first = createTestDir();
		const second = createTestDir();

		try {
			removeCreatedTestDir(first);
			assert.equal(existsSync(first), false);
			assert.ok(existsSync(second), "the other created root stays until its own removal");
		} finally {
			removeCreatedTestDir(second);
		}
	});

	void it("keeps creating fresh roots after a removal", () => {
		const first = createTestDir();
		removeCreatedTestDir(first);
		const second = createTestDir();

		try {
			assert.notEqual(first, second);
			assert.ok(existsSync(second));
		} finally {
			removeCreatedTestDir(second);
		}
	});

	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		void it(`removes created roots when ${signal} ends the process, which still dies by that signal`, async () => {
			const { dir, endSignal, output } = await signalProbe(signal);

			assert.equal(endSignal, signal, output);
			assert.equal(existsSync(dir), false, `the root outlived ${signal}: ${dir}`);
		});
	}

	void it("removes the private cache root of the test baseline when a signal ends the process", async () => {
		const { dir, endSignal, output } = await signalProbe("SIGTERM", "", CACHE_ROOT);

		assert.equal(endSignal, "SIGTERM", output);
		assert.ok(basename(dir).startsWith("pi-subagents-test-cache-"), dir);
		assert.equal(existsSync(dir), false, `the cache root outlived SIGTERM: ${dir}`);
	});

	void it("leaves the roots to the exit when another listener handles the signal", async () => {
		const { dir, code, output } = await signalProbe(
			"SIGTERM",
			`process.on("SIGTERM", () => { console.log("kept=" + existsSync(dir)); process.exit(0); });`,
		);

		assert.equal(code, 0, output);
		assert.match(output, /^kept=true$/m, "the root stays while the other listener runs");
		assert.equal(existsSync(dir), false, "the exit removes the root");
	});
});
