import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The Pi agent configuration root: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`.
 *
 * A leaf module without Pi imports, so modules that must stay free of the Pi
 * packages (`src/worktree/`, which the detached verifier supervisor loads) can
 * share the rule with the agent definitions.
 */
export function getAgentConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}
