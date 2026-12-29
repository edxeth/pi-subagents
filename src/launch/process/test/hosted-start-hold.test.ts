import { spawn } from "node:child_process";
import { chmodSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../../../../test/support/index.ts";

const SOURCE = pathToFileURL(resolve(import.meta.dirname, "..", "..", "..")).href;

const FAKE_HERDR_CORE = `#!/bin/sh
case "$1" in
run) printf '{"address":"t7"}\\n';;
get) printf '{"address":"t7","state":"live","pid":%s}\\n' "$PPID";;
ls) printf '{"terminals":[]}\\n';;
*) exit 1;;
esac
`;

const RESUME_FIXTURE = `
import { deliverResumedBackground } from "${SOURCE}/resume/resume-delivery.ts";
const running = { parentClosePolicy: "terminate", worktree: {} };
await deliverResumedBackground({ running, sessionFile: \`\${process.env.TMPDIR}/example.jsonl\`, name: "example", invocationMetadata: undefined,
	resumeEnvVars: {}, resumeCwd: undefined, expandedTask: "hello", extensionArgs: [], parityArgs: [] });
console.log("CONFIRMED", running.hostedTerminal);
running.childProcess.stopWatching();
`;

function runUnheldParent(testSignal: AbortSignal) {
	const dir = createTestDir();
	const bin = join(dir, "bin");
	const script = join(dir, "resume.mjs");
	mkdirSync(bin);
	writeFileSync(join(bin, "herdr-core"), FAKE_HERDR_CORE);
	chmodSync(join(bin, "herdr-core"), 0o755);
	writeFileSync(script, RESUME_FIXTURE);

	const child = spawn(process.execPath, [script], {
		env: { HOME: dir, TMPDIR: dir, HC_TERMINAL_ID: "t1", PATH: `${bin}:${process.env.PATH ?? ""}` },
		stdio: ["ignore", "pipe", "pipe"],
		signal: testSignal,
		killSignal: "SIGKILL",
	});

	let output = "";
	child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

	return new Promise<{ output: string; code: number | null }>((done, fail) => {
		child.once("error", fail);
		child.once("close", (code) => done({ output, code }));
	});
}

void describe("a parent process that nothing else keeps alive, while a hosted child starts", () => {
	void it("stays alive until a resumed hosted child confirms its start", async (t) => {
		const run = await runUnheldParent(t.signal);

		assert.match(run.output, /CONFIRMED t7/, run.output);
		assert.equal(run.code, 0);
	});
});
