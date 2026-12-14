import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach } from "node:test";
import { trackTempRoot } from "./temp-roots.ts";

// WARNING: a session_start of the extension reads <agent dir>/pi-subagents.json (panel collapse state); without this a suite reads the developer's ~/.pi/agent. env.ts restores PI_CODING_AGENT_DIR after each test.
export function usePrivateAgentDir(options: { withAgent?: boolean } = {}) {
	beforeEach(() => {
		const dir = trackTempRoot(mkdtempSync(join(tmpdir(), "pi-subagents-test-agent-dir-")));

		if (options.withAgent) {
			mkdirSync(join(dir, "agents"));
			writeFileSync(
				join(dir, "agents", "worker.md"),
				"---\nname: worker\ndescription: Worker for wiring tests\n---\n\nWorker body.",
			);
		}

		process.env.PI_CODING_AGENT_DIR = dir;
	});
}
