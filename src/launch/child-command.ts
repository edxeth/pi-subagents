import { existsSync } from "node:fs";
import { basename } from "node:path";
import { buildParentEnvSnapshot } from "./child-env.ts";

export interface PiInvocation {
	command: string;
	args: string[];
}

/**
 * Split a command override into argv parts. This intentionally supports only
 * shell-style quoting/escaping, not expansion or operators, because the result
 * is also used with spawn() for background subagents.
 */
export function parseCommandWords(command: string): string[] {
	const words: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaping = false;

	for (const char of command.trim()) {
		if (escaping) {
			current += char;
			escaping = false;
			continue;
		}

		if (char === "\\" && quote !== "'") {
			escaping = true;
			continue;
		}

		if ((char === "'" || char === '"') && quote === null) {
			quote = char;
			continue;
		}

		if (char === quote) {
			quote = null;
			continue;
		}

		if (/\s/.test(char) && quote === null) {
			if (current) {
				words.push(current);
				current = "";
			}

			continue;
		}

		current += char;
	}

	if (escaping) current += "\\";

	if (quote !== null) throw new Error("PI_SUBAGENT_PI_COMMAND has an unterminated quote");

	if (current) words.push(current);

	return words;
}

/**
 * Resolve the correct pi binary path for spawn(). Handles node, bun,
 * bundled executables, and opt-in wrapper commands.
 */
export function getPiInvocation(args: string[]): PiInvocation {
	const override = process.env.PI_SUBAGENT_PI_COMMAND?.trim();

	if (override) {
		const parts = parseCommandWords(override);

		if (parts.length === 0) {
			throw new Error("PI_SUBAGENT_PI_COMMAND did not contain a command");
		}

		return { command: parts[0], args: [...parts.slice(1), ...args] };
	}

	return getParentPiInvocation(args) ?? { command: "pi", args };
}

/**
 * The parent's own Pi: the entry script it runs from, or a bundled executable.
 * Undefined when only the `pi` on `PATH` is left, which can be any version.
 */
function getParentPiInvocation(args: string[]): PiInvocation | undefined {
	const currentScript = process.argv[1];

	if (currentScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);

	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return undefined;
}

/**
 * Whether children run the parent's own Pi, so the parent's Pi version is the
 * child's. False for a `PI_SUBAGENT_PI_COMMAND` wrapper and for the `pi` on
 * `PATH`, whose versions the parent cannot know without probing.
 */
export function childRunsParentPi(): boolean {
	return !process.env.PI_SUBAGENT_PI_COMMAND?.trim() && getParentPiInvocation([]) !== undefined;
}

export function getSubagentChildProcessEnv(
	_invocation: PiInvocation,
	envVars: Record<string, string>,
	denyPatterns: string[] = [],
): NodeJS.ProcessEnv {
	// Background children get the same snapshot policy as interactive ones:
	// deny-filtered and stripped of shell bookkeeping the child recomputes.
	return { ...buildParentEnvSnapshot(process.env, denyPatterns), ...envVars };
}
