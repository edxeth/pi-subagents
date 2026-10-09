// Points this checkout's git hooks at the tracked `.githooks/` directory.
// Runs from the `prepare` lifecycle script, so `bun install` and `npm install`
// enable the hooks. It does nothing outside a git checkout of this package,
// for example when the package is installed as a dependency.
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
		// git is missing or the package is not inside a work tree.
		return undefined;
	}
}

function readLocalHooksPath() {
	try {
		return git("config", "--local", "--get", "core.hooksPath");
	} catch {
		// `git config --get` exits 1 when the key is unset.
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
