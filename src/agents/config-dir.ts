import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function expandHomeDir(path: string) {
	if (path === "~") return homedir();

	return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

// WARNING: mirrors Pi's getAgentDir (normalizePath): an empty value is unset, a leading ~ is the home folder, a file:// URL is its path.
export function getAgentConfigDir(env: NodeJS.ProcessEnv = process.env) {
	const dir = env.PI_CODING_AGENT_DIR;

	if (!dir) return join(homedir(), ".pi", "agent");

	return dir.startsWith("file://") ? fileURLToPath(dir) : expandHomeDir(dir);
}

// WARNING: Pi's own layout: the launcher files a child's session here, and the orphan sweep cleans the same folder.
export function piSessionsFolder(agentConfigDir: string) {
	return join(agentConfigDir, "sessions");
}

export function projectAgentsDir(baseCwd: string, ...subdirs: string[]) {
	return join(baseCwd, ".pi", "agents", ...subdirs);
}

function canonicalDir(path: string) {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

export function trustedProjectAgentsDir(baseCwd: string, trustedProjectCwd: string | null, ...subdirs: string[]) {
	if (trustedProjectCwd === null || canonicalDir(baseCwd) !== canonicalDir(trustedProjectCwd)) return null;

	return projectAgentsDir(baseCwd, ...subdirs);
}
