import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getEnvAgentConfigDir } from "../../agents/agent-env.ts";
import { expandHomeDir, getAgentConfigDir, piSessionsFolder } from "../../agents/config-dir.ts";
import type { AgentDefaults } from "../../agents/definitions.ts";
import type { SubagentParamsInput } from "../../types.ts";
import type { StoredSubagentLaunchMetadata } from "../../session/session-files.ts";

export function resolveSubagentCwd(rawCwd: string | null, baseCwd = process.cwd()) {
	if (!rawCwd) return baseCwd;

	return rawCwd.startsWith("/") ? rawCwd : join(baseCwd, rawCwd);
}

function sameDir(left: string, right: string) {
	return resolve(expandHomeDir(left)) === resolve(expandHomeDir(right));
}

function isProjectAgentConfigDir(dir: string) {
	const path = resolve(expandHomeDir(dir));

	return basename(path) === "agent" && basename(dirname(path)) === ".pi" && path !== join(homedir(), ".pi", "agent");
}

// WARNING: launches before this check auto-selected <project>/.pi/agent; a resume drops it unless the operator named it.
export function persistedUserAgentConfigDir(
	metadata: Pick<StoredSubagentLaunchMetadata, "agentConfigDir" | "env"> | undefined,
) {
	const stored = metadata?.agentConfigDir;

	if (!stored || !isProjectAgentConfigDir(stored)) return stored;

	const named = [getEnvAgentConfigDir(metadata.env), getAgentConfigDir()].some((dir) => !!dir && sameDir(dir, stored));

	return named ? stored : undefined;
}

export interface ResolvedSubagentRuntimePaths {
	rawCwd: string | null;
	cwdBase: string;
	effectiveCwd: string | null;
	localAgentConfigDir: string | null;
	effectiveAgentConfigDir: string;
	targetCwdForSession: string;
	sessionDir: string;
}

// WARNING: mirrors Pi's getDefaultSessionDir (core/session-manager), which it does not export: same name, and the folder exists afterwards.
function getDefaultSessionDirFor(cwd: string, agentConfigDir: string) {
	const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	const sessionDir = join(piSessionsFolder(agentConfigDir), safePath);
	mkdirSync(sessionDir, { recursive: true });

	return sessionDir;
}

export function resolveSubagentRuntimePaths(
	params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
	parentCwd: string,
	parentSessionDir: string,
) {
	const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
	const cwdBase = params.cwd ? parentCwd : (agentDefs?.cwdBase ?? parentCwd);
	const effectiveCwd = rawCwd ? resolveSubagentCwd(rawCwd, cwdBase) : null;
	const localAgentConfigDir = getEnvAgentConfigDir(agentDefs?.env);
	const effectiveAgentConfigDir = localAgentConfigDir ?? getAgentConfigDir();
	const targetCwdForSession = effectiveCwd ?? parentCwd;

	return {
		rawCwd,
		cwdBase,
		effectiveCwd,
		localAgentConfigDir,
		effectiveAgentConfigDir,
		targetCwdForSession,
		sessionDir: localAgentConfigDir
			? getDefaultSessionDirFor(targetCwdForSession, localAgentConfigDir)
			: parentSessionDir,
	};
}
