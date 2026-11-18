import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOOKS_PATH = ".githooks";

const packageRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));

function git(...args) {
	return execFileSync("git", args, { cwd: packageRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function readGitTopLevel() {
	try {
		return realpathSync(git("rev-parse", "--show-toplevel"));
	} catch {
		return undefined;
	}
}

function readLocalHooksPath() {
	try {
		return git("config", "--local", "--get", "core.hooksPath");
	} catch {
		return undefined;
	}
}

if (readGitTopLevel() === packageRoot) {
	const current = readLocalHooksPath();

	if (current === undefined) {
		git("config", "--local", "core.hooksPath", HOOKS_PATH);
		console.log(`install-git-hooks: set core.hooksPath to ${HOOKS_PATH}`);
	} else if (current !== HOOKS_PATH) {
		console.warn(
			`install-git-hooks: core.hooksPath is already "${current}"; left unchanged. Run \`git config core.hooksPath ${HOOKS_PATH}\` to enable this repository's pre-commit checks.`,
		);
	}
}
