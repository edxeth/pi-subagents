import { launchedCacheRoot, launchedRepositoryRoot } from "./launch-contract/child-launch-env.ts";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentConfigDir } from "./agents/config-dir.ts";

export const PROJECTS_CACHE_FOLDER = "projects";

export const VERIFIER_CACHE_FOLDER = "llm-verifier";

// WARNING: a worktree snapshot leaves these folders of the cache out, because they hold copies of prompts and verified-run environments; add every new top folder with such content.
export const CACHE_CONTENT_FOLDERS = [PROJECTS_CACHE_FOLDER, VERIFIER_CACHE_FOLDER] as const;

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
	return join(getCacheRoot(), PROJECTS_CACHE_FOLDER, getProjectName(cwd));
}

export function getSessionCacheDir(cwd: string, sessionId: string) {
	return join(getProjectCacheDir(cwd), "sessions", sessionId);
}
