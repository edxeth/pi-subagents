export function nodeScriptArgv(script: string, args: readonly string[]) {
	const command = [process.execPath, script, ...args];

	return process.versions.bun ? ["env", "BUN_BE_BUN=1", ...command] : command;
}
