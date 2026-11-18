import { existsSync } from "node:fs";
import { basename } from "node:path";
import { buildParentEnvSnapshot } from "./child-env.ts";

export interface PiInvocation {
	command: string;
	args: string[];
}

export function parseCommandWords(command: string) {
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

export function getPiInvocation(args: string[]) {
	const override = process.env.PI_SUBAGENT_PI_COMMAND?.trim();

	if (override) {
		const parts = parseCommandWords(override);

		if (parts.length === 0) {
			throw new Error("PI_SUBAGENT_PI_COMMAND did not contain a command");
		}

		return { command: parts[0], args: [...parts.slice(1), ...args] } satisfies PiInvocation;
	}

	return getParentPiInvocation(args) ?? { command: "pi", args };
}

function getParentPiInvocation(args: string[]) {
	const currentScript = process.argv[1];

	if (currentScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] } satisfies PiInvocation;
	}

	const execName = basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);

	if (!isGenericRuntime) {
		return { command: process.execPath, args } satisfies PiInvocation;
	}

	return undefined;
}

export function childRunsParentPi() {
	return !process.env.PI_SUBAGENT_PI_COMMAND?.trim() && getParentPiInvocation([]) !== undefined;
}

export function getSubagentChildProcessEnv(
	_invocation: PiInvocation,
	envVars: Record<string, string>,
	denyPatterns: string[] = [],
) {
	return { ...buildParentEnvSnapshot(process.env, denyPatterns), ...envVars };
}
