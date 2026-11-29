import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";

export function trustProjectForTest(project: string) {
	process.env.PI_CODING_AGENT_DIR ??= mkdtempSync(join(tmpdir(), "pi-subagents-test-agent-dir-"));
	new ProjectTrustStore(getAgentDir()).set(project, true);

	return () => true;
}
