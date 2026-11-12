/**
 * The argv that runs a Node script with the runtime of this Pi. A compiled Bun app runs its bundled entrypoint unless
 * `BUN_BE_BUN=1` puts it in runtime mode. A leaf without imports: the lazily loaded hosted-terminal cleanup uses it too.
 */
export function nodeScriptArgv(script: string, args: readonly string[]): string[] {
	const command = [process.execPath, script, ...args];

	return process.versions.bun ? ["env", "BUN_BE_BUN=1", ...command] : command;
}
