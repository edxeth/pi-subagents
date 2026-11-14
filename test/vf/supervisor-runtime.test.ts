import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { waitForVerifiedRunResult } from "../../src/vf/run/client.ts";
import { resolveSupervisorRuntime } from "../../src/vf/supervisor/spawn.ts";
import { assert, createTestDir } from "../support/index.ts";
import { buildSupervisedRun, gitRun, setupVerifiedRunFixture } from "../support/verified-runs.ts";
import { isolateGitForSuite } from "../support/git-repository.ts";

/**
 * Supervisor runtime resolution: the env override, the generic node/bun
 * interpreter path, and the bundled-binary fallback through PATH runtimes
 * (fake PATH entries; nothing is executed beyond `--version` probes). The
 * last suite runs a whole verified run under an override, so the detached
 * supervisor entry loads its full import graph (`src/worktree/*`, typebox)
 * with that runtime.
 */

const RUN_TIMEOUT = 120_000;

let fakePathDir = "";

let savedPath: string | undefined;

let savedOverride: string | undefined;

let runFixtureRoot = "";

function withFakePath(fn: () => void): void {
	fakePathDir = createTestDir();
	savedPath = process.env.PATH;
	process.env.PATH = fakePathDir;

	try {
		fn();
	} finally {
		process.env.PATH = savedPath;
		savedPath = undefined;
		rmSync(fakePathDir, { recursive: true, force: true });
		fakePathDir = "";
	}
}

function pathEntry(name: string, contents?: string): string {
	const file = join(fakePathDir, name);
	writeFileSync(file, contents ?? "#!/bin/sh\n");
	chmodSync(file, 0o755);

	return file;
}

function fakeNode(version: string): string {
	return pathEntry("node", `#!/bin/sh\necho "${version}"\n`);
}

afterEach(() => {
	if (savedPath !== undefined) {
		process.env.PATH = savedPath;
		savedPath = undefined;
	}

	if (savedOverride !== undefined) {
		if (savedOverride === "") delete process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME;
		else process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME = savedOverride;
		savedOverride = undefined;
	}

	if (fakePathDir) {
		rmSync(fakePathDir, { recursive: true, force: true });
		fakePathDir = "";
	}

	if (runFixtureRoot) {
		rmSync(runFixtureRoot, { recursive: true, force: true });
		runFixtureRoot = "";
	}
});

void describe("resolveSupervisorRuntime", () => {
	void it("splits the PI_SUBAGENT_SUPERVISOR_RUNTIME override into command and preArgs", () => {
		savedOverride = process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME ?? "";
		process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME = "node --experimental-strip-types --no-warnings";

		const runtime = resolveSupervisorRuntime();
		assert.deepEqual(runtime, {
			command: "node",
			preArgs: ["--experimental-strip-types", "--no-warnings"],
			label: "node",
		});
	});

	void it("fails closed when the override carries no command", () => {
		savedOverride = process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME ?? "";
		process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME = '   ""  ';

		assert.throws(() => resolveSupervisorRuntime(), /did not contain a command/);
	});

	void it("reuses this process when it already is a plain node or bun interpreter", () => {
		const runtime = resolveSupervisorRuntime("/usr/local/bin/node");
		assert.deepEqual(runtime, { command: "/usr/local/bin/node", preArgs: [], label: "node" });

		const bun = resolveSupervisorRuntime("/opt/bun/bin/bun.exe");
		assert.deepEqual(bun, { command: "/opt/bun/bin/bun.exe", preArgs: [], label: "bun" });
	});

	void it("prefers bun on PATH for a bundled pi binary", () => {
		withFakePath(() => {
			const bun = pathEntry("bun");

			const runtime = resolveSupervisorRuntime("/opt/pi/pi");
			assert.deepEqual(runtime, { command: bun, preArgs: [], label: "bun" });
		});
	});

	void it("accepts a PATH node that strips types natively", () => {
		withFakePath(() => {
			const node = fakeNode("v23.6.1");

			const runtime = resolveSupervisorRuntime("/opt/pi/pi");
			assert.deepEqual(runtime, { command: node, preArgs: [], label: "node" });
		});
	});

	void it("fails closed when PATH node is too old and bun is absent", () => {
		withFakePath(() => {
			fakeNode("v20.11.0");

			assert.throws(() => resolveSupervisorRuntime("/opt/pi/pi"), /Cannot find a runtime for the detached supervisor/);
		});
	});

	void it("fails closed when the PATH node version probe is unreadable", () => {
		withFakePath(() => {
			fakeNode("not-a-version");

			assert.throws(() => resolveSupervisorRuntime("/opt/pi/pi"), /Cannot find a runtime for the detached supervisor/);
		});
	});
});

/** The first `bun` on PATH, or null; the bun override case runs only where bun is installed. */
function bunOnPath(): string | null {
	for (const dir of (process.env.PATH ?? "").split(":")) {
		const candidate = join(dir, "bun");

		if (dir && existsSync(candidate)) return candidate;
	}

	return null;
}

/**
 * A full verified run with the supervisor started by `override`: the run
 * completes only if the entry loaded every import (claims, capture, and the
 * handoff in `src/worktree/*`, the run-record schemas in typebox) and drove
 * the attempts on their worktrees.
 */
async function runUnderOverride(override: string, runtimeName: string): Promise<void> {
	const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
	runFixtureRoot = parent;
	savedOverride = process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME ?? "";
	process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME = override;

	const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
		{ marker: "VF-GOOD", change: "good change" },
		{ marker: "VF-MID", change: "mid change" },
	]);

	const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
	const log = existsSync(join(runDir, "supervisor.log")) ? readFileSync(join(runDir, "supervisor.log"), "utf8") : "";
	assert.equal(manifest.state, "completed", `the run completes under ${override}; supervisor log:\n${log}`);
	assert.equal(manifest.lease?.label, runtimeName, "the supervisor process ran under the override's runtime");
	const handoff = manifest.result?.handoff;
	assert.ok(handoff, "the supervisor rendered the winner's handoff");
	assert.equal(gitRun(repo, "rev-parse", `refs/heads/${handoff.branch}`), handoff.captureCommit);
}

void describe("verified supervisor under a runtime override (live processes)", () => {
	// The supervisor's own Git calls inherit process.env: none of the developer's Git configuration.
	isolateGitForSuite();

	void it("runs the supervisor with the override's command and its arguments before the entry", async () => {
		// The preload records which script the supervisor runtime started:
		// proof that the override's arguments reached the command line.
		const preloadDir = createTestDir();
		const marker = join(preloadDir, "started.txt");
		const preload = join(preloadDir, "preload.mjs");
		writeFileSync(
			preload,
			`import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, \`\${process.argv[1]}\\n\`);\n`,
		);

		try {
			await runUnderOverride(`"${process.execPath}" --import ${pathToFileURL(preload).href}`, "node");
			assert.match(readFileSync(marker, "utf8"), /verified-main\.ts\n/, "the preload ran in the supervisor process");
		} finally {
			rmSync(preloadDir, { recursive: true, force: true });
		}
	});

	const bun = bunOnPath();

	void it("runs the supervisor under bun", { skip: bun ? false : "bun is not on PATH" }, async () => {
		await runUnderOverride(`"${bun}"`, "bun");
	});
});
