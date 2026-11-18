// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./support/index.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";

// The root teardown of scripts/live-test-teardown.mjs must run once on SIGINT, SIGTERM and SIGHUP: a worktree live
// script whose terminal closes (SIGHUP) must still stop its processes and remove its temp root with the credential
// copies. Each case runs createRootTeardown in its own Node process; no Pi process, model or live app is involved.

const teardownUrl = pathToFileURL(resolve(import.meta.dirname, "..", "scripts", "live-test-teardown.mjs")).href;

const RUN_TIMEOUT_MS = 60_000;

interface TeardownRun {
	status: number | null;
	signal: NodeJS.Signals | null;
	output: string;
	removals: number;
	rootLeft: boolean;
}

/**
 * Start a driver that registers a root teardown, starts one owned process and waits forever, send it `signal` once it
 * is ready, and report how it ended. With `hangUp`, the driver's stdout and stderr are closed first, as a closed terminal leaves them.
 */
async function signalTeardown(signal: NodeJS.Signals, { hangUp }: { hangUp: boolean }): Promise<TeardownRun> {
	const scratch = mkdtempSync(join(tmpdir(), "live-teardown-signal-"));
	const tmpRoot = join(scratch, "root");
	const removals = join(scratch, "removals.log");
	writeFileSync(removals, "");
	const driver = join(scratch, "driver.mjs");
	writeFileSync(
		driver,
		`import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_FILES, createRootTeardown } from ${JSON.stringify(teardownUrl)};
const tmpRoot = ${JSON.stringify(tmpRoot)};
const configDir = join(tmpRoot, "agent");
mkdirSync(configDir, { recursive: true });
for (const name of CREDENTIAL_FILES) writeFileSync(join(configDir, name), "{}\\n");
createRootTeardown({
  tmpRoot,
  configDir,
  removeRoot: () => {
    appendFileSync(${JSON.stringify(removals)}, "removed\\n");
    rmSync(tmpRoot, { recursive: true, force: true });
  },
});
// An owned process (its arguments name the root) that takes a moment to stop, as a detached Pi process does.
const owned = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300)); console.log('up'); setInterval(() => {}, 1000);", tmpRoot], { stdio: ["ignore", "pipe", "ignore"] });
await new Promise((done) => owned.stdout.once("data", done));
console.log("ready");
// The scenario keeps logging while the teardown runs, as a live script reports its progress.
setInterval(() => console.error("progress"), 20);
`,
	);

	try {
		const child = spawn(process.execPath, [driver], {
			stdio: ["ignore", "pipe", "pipe"],
			timeout: RUN_TIMEOUT_MS,
		});

		let output = "";
		child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

		const ended = new Promise<[number | null, NodeJS.Signals | null]>((done) =>
			child.on("exit", (code, sig) => done([code, sig])),
		);

		child.stdout.once("data", () => {
			if (!hangUp) {
				child.kill(signal);

				return;
			}

			// Signal only once both pipes are closed, so the driver's next write fails as on a closed terminal.
			let open = 2;

			for (const stream of [child.stdout, child.stderr]) {
				stream.once("close", () => {
					open -= 1;

					if (open === 0) child.kill(signal);
				});
				stream.destroy();
			}
		});

		const [status, exitSignal] = await ended;

		return {
			status,
			signal: exitSignal,
			output,
			removals: readFileSync(removals, "utf8").split("\n").filter(Boolean).length,
			rootLeft: existsSync(tmpRoot),
		};
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

void describe("live-test root teardown on signals", { concurrency: true }, () => {
	// A closed terminal sends SIGHUP and leaves stdout and stderr unwritable; the teardown must still finish.
	void it("runs the root teardown once on SIGHUP after the terminal is gone and still dies of SIGHUP", async () => {
		const run = await signalTeardown("SIGHUP", { hangUp: true });

		assert.equal(run.signal, "SIGHUP", `status ${run.status}: ${run.output}`);
		assert.equal(run.removals, 1, run.output);
		assert.equal(run.rootLeft, false, "the temp root with its credential copies was left behind");
	});

	for (const [signal, code] of [
		["SIGINT", 130],
		["SIGTERM", 143],
	] as const) {
		void it(`runs the root teardown once on ${signal} and exits ${code}`, async () => {
			const run = await signalTeardown(signal, { hangUp: false });

			assert.equal(run.status, code, `signal ${run.signal}: ${run.output}`);
			assert.equal(run.removals, 1, run.output);
			assert.equal(run.rootLeft, false, "the temp root with its credential copies was left behind");
		});
	}
});
