import { fileURLToPath } from "node:url";

const RUN_CHILD_PATH = fileURLToPath(new URL("./run-child.mjs", import.meta.url));

export function nodeScriptArgv(script: string, args: readonly string[]) {
	const command = [process.execPath, script, ...args];

	return process.versions.bun ? ["env", "BUN_BE_BUN=1", ...command] : command;
}

export function runChildArgv(capsulePath: string) {
	return nodeScriptArgv(RUN_CHILD_PATH, [capsulePath]);
}
