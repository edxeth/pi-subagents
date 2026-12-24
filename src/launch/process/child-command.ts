import { existsSync } from "node:fs";
import { basename } from "node:path";
import { buildParentEnvSnapshot } from "./child-env.ts";

const PI_COMMAND_ENV = "PI_SUBAGENT_PI_COMMAND";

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

	if (quote !== null) throw new Error(`${PI_COMMAND_ENV} has an unterminated quote`);

	if (current) words.push(current);

	return words;
}

type ParentProcess = Pick<NodeJS.Process, "argv" | "execPath">;

function piCommandOverride() {
	return process.env[PI_COMMAND_ENV]?.trim();
}

export function getPiInvocation(args: string[], parent: ParentProcess = process) {
	const override = piCommandOverride();

	if (override) {
		const parts = parseCommandWords(override);

		if (parts.length === 0) {
			throw new Error(`${PI_COMMAND_ENV} did not contain a command`);
		}

		return { command: parts[0], args: [...parts.slice(1), ...args] } satisfies PiInvocation;
	}

	return getParentPiInvocation(args, parent) ?? { command: "pi", args };
}

function getParentPiInvocation(args: string[], parent: ParentProcess) {
	const currentScript = parent.argv[1];

	if (currentScript && existsSync(currentScript)) {
		return { command: parent.execPath, args: [currentScript, ...args] } satisfies PiInvocation;
	}

	const execName = basename(parent.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);

	if (!isGenericRuntime) {
		return { command: parent.execPath, args } satisfies PiInvocation;
	}

	return undefined;
}

export function childRunsParentPi(parent: ParentProcess = process) {
	return !piCommandOverride() && getParentPiInvocation([], parent) !== undefined;
}

export function getSubagentChildProcessEnv(
	_invocation: PiInvocation,
	envVars: Record<string, string>,
	denyPatterns: string[] = [],
) {
	return { ...buildParentEnvSnapshot(process.env, denyPatterns), ...envVars };
}
