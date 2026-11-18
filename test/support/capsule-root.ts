import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.PI_SUBAGENT_ENV_CAPSULE_DIR) {
	const capsuleRoot = mkdtempSync(join(tmpdir(), "pi-subagents-test-capsules-"));
	process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;
	process.on("exit", () => {
		try {
			rmSync(capsuleRoot, { recursive: true, force: true });
		} catch {}
	});
}
