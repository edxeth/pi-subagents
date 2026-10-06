import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveSupervisorRuntime } from "../../src/vf/supervisor/spawn.ts";
import { assert, createTestDir } from "../support/index.ts";

/**
 * Supervisor runtime resolution: the env override, the generic node/bun
 * interpreter path, and the bundled-binary fallback through PATH runtimes
 * (fake PATH entries; nothing is executed beyond `--version` probes).
 */

let fakePathDir = "";

let savedPath: string | undefined;

let savedOverride: string | undefined;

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
