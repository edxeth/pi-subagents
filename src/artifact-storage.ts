import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function resolveArtifactProjectRoot(cwd: string): string {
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

export function getArtifactStorageRoot(): string {
	const envRoot = process.env.PI_ARTIFACT_PROJECT_ROOT?.trim();

	return envRoot ? resolve(envRoot) : join(homedir(), ".pi", "history");
}

/**
 * The project folder name artifacts are filed under. A worktree child, and
 * every child below it, inherits the top-level session's repository root in
 * `PI_SUBAGENT_REPOSITORY_ROOT`, so its artifacts land under that repository's
 * name rather than its worktree folder's.
 */
export function getArtifactProjectName(cwd: string): string {
	const repositoryRoot = process.env.PI_SUBAGENT_REPOSITORY_ROOT?.trim();

	if (repositoryRoot) return basename(resolve(repositoryRoot));

	return basename(resolveArtifactProjectRoot(cwd));
}

export function getProjectArtifactsDir(cwd: string): string {
	return join(getArtifactStorageRoot(), getArtifactProjectName(cwd), "artifacts");
}

/** Transcript exports of a project: one folder per observing session (see `src/runtime/transcript-export-lifetime.ts`). */
export function getTranscriptExportsRoot(cwd: string): string {
	return join(getArtifactStorageRoot(), getArtifactProjectName(cwd), "transcript-exports");
}

export function getSessionArtifactDir(cwd: string, sessionId: string): string {
	return join(getProjectArtifactsDir(cwd), sessionId);
}

export function resolveSessionArtifactPath(cwd: string, sessionId: string, name: string): string {
	return resolve(getSessionArtifactDir(cwd, sessionId), name);
}
