import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { scheduleOrphanSidecarSweep } from "../orphan-sidecar-sweep.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

function sessionIn(folder: string, name = "s.jsonl") {
	const sessionFile = join(folder, name);
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "s-1", timestamp: new Date().toISOString(), cwd: "/work" })}\n`,
	);

	return SessionManager.open(sessionFile, folder, "/work");
}

function oldOrphan(folder: string, name = "gone.jsonl.state") {
	const path = join(folder, name);
	writeFileSync(path, "{}\n");
	const when = new Date(Date.now() - TWO_DAYS_MS);
	utimesSync(path, when, when);

	return path;
}

void describe("orphan side file sweep at session start", () => {
	void it("cleans Pi's sessions folder in the background of a long-lived top-level session only", async () => {
		const agentDir = join(createTestDir(), "agent");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const own = join(agentDir, "sessions", "--work--");
		const other = join(agentDir, "sessions", "--other--");
		mkdirSync(own, { recursive: true });
		mkdirSync(other, { recursive: true });
		const topLevelOrphan = oldOrphan(other);
		const notices: string[] = [];

		const sweep = scheduleOrphanSidecarSweep(extensionContext({ sessionManager: sessionIn(own) }), (message) =>
			notices.push(message),
		);

		assert.equal(existsSync(topLevelOrphan), true, "nothing runs on the startup path");
		assert.ok(sweep, "a long-lived top-level session schedules the sweep");
		await sweep;
		assert.equal(existsSync(topLevelOrphan), false, "the sweep removed the orphan side file");
		assert.deepEqual(notices, []);
	});

	void it("never sweeps in a subagent or in a one-shot run, which would wait for the scan before it exits", async () => {
		const agentDir = join(createTestDir(), "agent");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const own = join(agentDir, "sessions", "--work--");
		mkdirSync(own, { recursive: true });
		const sessionManager = sessionIn(own);

		const schedule = (mode: ExtensionContext["mode"]) =>
			scheduleOrphanSidecarSweep(extensionContext({ mode, sessionManager }), () => {});

		assert.equal(schedule("print"), undefined);
		assert.equal(schedule("json"), undefined);

		for (const mode of ["tui", "rpc"] as const) {
			const sweep = schedule(mode);
			assert.ok(sweep, `a ${mode} session sweeps`);
			// oxlint-disable-next-line no-await-in-loop -- one sweep at a time over the same folder
			await sweep;
		}

		process.env.PI_SUBAGENT_SESSION = "/tmp/child.jsonl";
		assert.equal(schedule("tui"), undefined);
		delete process.env.PI_SUBAGENT_SESSION;
	});
});
