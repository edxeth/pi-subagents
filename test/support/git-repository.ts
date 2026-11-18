import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before } from "node:test";
import { createTestDir } from "./fixture-kit.ts";

/**
 * Environment keys that decide which Git configuration a `git` call sees.
 * `isolateGitForSuite` pins them in `process.env` for one suite, because the
 * production Git runner inherits `process.env`; `test/support/env.ts` does
 * not track them, so the suite restores them itself.
 */
const SUITE_GIT_ENV_KEYS = [
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_NOSYSTEM",
	"XDG_CONFIG_HOME",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
] as const;

/**
 * Run a suite's real `git` calls without the developer's configuration: no
 * global or system config file, no global excludes file, no identity, and
 * none of the location variables a shell may export. Call it inside
 * `describe`; it registers the suite's `before` and `after` hooks.
 */
export function isolateGitForSuite(): void {
	const saved = new Map<string, string | undefined>();

	before(() => {
		for (const key of SUITE_GIT_ENV_KEYS) {
			saved.set(key, process.env[key]);
			delete process.env[key];
		}

		const configHome = join(createTestDir(), "config-home");
		mkdirSync(configHome, { recursive: true });
		process.env.GIT_CONFIG_GLOBAL = "/dev/null";
		process.env.GIT_CONFIG_NOSYSTEM = "1";
		process.env.XDG_CONFIG_HOME = configHome;
	});

	after(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

/** Fixture commits need an identity; the code under test must not see one, so it goes only to fixture calls. */
const FIXTURE_IDENTITY_ENV = {
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@localhost",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@localhost",
} as const;

/** Run `git` for a fixture and return its stdout. Throws with the command, folder, and stderr on failure. */
export function gitOut(cwd: string, args: readonly string[]): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...FIXTURE_IDENTITY_ENV },
	});

	if (result.error) throw result.error;

	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd} (exit ${result.status}): ${result.stderr}`);
	}

	return result.stdout;
}

/** `gitOut` for single-line answers such as `rev-parse`. */
export function gitLine(cwd: string, args: readonly string[]): string {
	return gitOut(cwd, args).trim();
}

/** Write files below `root`, creating folders as needed. Keys are relative paths with `/` separators. */
function writeRepositoryFiles(root: string, files: Readonly<Record<string, string>>): void {
	for (const [relativePath, content] of Object.entries(files)) {
		const file = join(root, relativePath);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);
	}
}

/**
 * Create a repository at `root` whose first commit holds `files`, so HEAD exists.
 * Returns `root` for call chaining.
 */
export function createCommittedRepository(
	root: string,
	files: Readonly<Record<string, string>> = { "a.txt": "alpha\n" },
): string {
	mkdirSync(root, { recursive: true });
	gitOut(root, ["init", "--quiet", "--initial-branch=main"]);
	writeRepositoryFiles(root, files);
	gitOut(root, ["add", "-A"]);
	gitOut(root, ["commit", "--quiet", "--no-gpg-sign", "-m", "base"]);

	return root;
}
