import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { createTestDir } from "./fixture-kit.ts";

export function trustProjectForTest(project: string) {
	process.env.PI_CODING_AGENT_DIR ??= createTestDir();
	new ProjectTrustStore(getAgentDir()).set(project, true);

	return () => true;
}
