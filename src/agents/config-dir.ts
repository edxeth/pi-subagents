import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// WARNING: mirrors Pi's getAgentDir (normalizePath): an empty value is unset, a leading ~ is the home folder, a file:// URL is its path.
export function getAgentConfigDir(env: NodeJS.ProcessEnv = process.env) {
	const dir = env.PI_CODING_AGENT_DIR;

	if (!dir) return join(homedir(), ".pi", "agent");

	if (dir === "~") return homedir();

	if (dir.startsWith("~/")) return join(homedir(), dir.slice(2));

	return dir.startsWith("file://") ? fileURLToPath(dir) : dir;
}
