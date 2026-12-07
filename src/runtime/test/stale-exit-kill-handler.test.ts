import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "../../../test/support/index.ts";

const JOBS_MODULE = fileURLToPath(new URL("../background-jobs.ts", import.meta.url));

const PROBE = `
const handler = () => {};
const oldEntry = { runningShell: () => ({ pid: 1, startedAt: 0 }), holdsLiveShell: () => true, killGroupAtProcessExit: handler };
globalThis.piSubagentsJobExitKillV1 = { handler };
process.on("exit", handler);
globalThis.piSubagentsBackgroundJobsV1 = { entries: new Map([["j-0001", oldEntry]]), listeners: new Set() };
await import(process.argv[1]);
console.log(JSON.stringify({
	installed: process.listeners("exit").includes(handler),
	slotHandler: globalThis.piSubagentsJobExitKillV1.handler === undefined ? "none" : "kept",
	entryFields: Object.keys(oldEntry),
	jobs: globalThis.piSubagentsBackgroundJobsV1.entries.size,
}));
`;

void describe("stale process-exit kill after /reload", () => {
	void it("a reload removes the handler an earlier build left in the slot and the old entries' kill fields, keeping the jobs (in a fresh process, since the test barrel loads the job runtime)", () => {
		const output = execFileSync(process.execPath, ["--input-type=module", "-e", PROBE, JOBS_MODULE], {
			encoding: "utf8",
		});

		assert.deepEqual(JSON.parse(output), { installed: false, slotHandler: "none", entryFields: [], jobs: 1 });
	});
});
