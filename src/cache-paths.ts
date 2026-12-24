import { launchedCacheRoot, launchedRepositoryRoot } from "./launch/child-launch-env.ts";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentConfigDir } from "./agents/config-dir.ts";

export function resolveProjectRoot(cwd: string) {
	let dir = resolve(cwd);
	let packageRoot: string | null = null;

	while (true) {
		if (existsSync(join(dir, ".git"))) {
			return dir;
		}

		if (!packageRoot && existsSync(join(dir, "package.json"))) {
			packageRoot = dir;
		}

		const parent = dirname(dir);

		if (parent === dir) {
			return packageRoot ?? resolve(cwd);
		}

		dir = parent;
	}
}

export function getCacheRoot(env: NodeJS.ProcessEnv = process.env) {
	const envRoot = launchedCacheRoot(env);

	return resolve(envRoot || join(getAgentConfigDir(env), "cache", "pi-subagents"));
}

export function getProjectName(cwd: string) {
	const repositoryRoot = launchedRepositoryRoot();

	if (repositoryRoot) return basename(resolve(repositoryRoot));

	return basename(resolveProjectRoot(cwd));
}

export function getProjectCacheDir(cwd: string) {
	return join(getCacheRoot(), "projects", getProjectName(cwd));
}

export function getTranscriptExportsRoot(cwd: string) {
	return join(getProjectCacheDir(cwd), "transcript-exports");
}

export function getSessionCacheDir(cwd: string, sessionId: string) {
	return join(getProjectCacheDir(cwd), "sessions", sessionId);
}

export function resolveSessionCachePath(cwd: string, sessionId: string, name: string) {
	return resolve(getSessionCacheDir(cwd, sessionId), name);
}
