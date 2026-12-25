import { LAUNCHER_ONLY_VARIABLES } from "../../launch-contract/child-launch-env.ts";

export const PANE_IDENTITY_ENV_PATTERNS = ["COLORTERM", "HC_*", "TERM"] as const;

// WARNING: exact names, no pattern: a hosted terminal's environment is the herdr-core server's, and no deny-env filtered it.
export const HOSTED_TERMINAL_IDENTITY_KEYS = [
	"HC_TERMINAL_ID",
	"HC_SCOPE",
	"HC_SESSION",
	"HC_TERMINAL_SOCKET",
	"TERM",
	"TERM_PROGRAM",
	"COLORTERM",
] as const;

const ENV_DENY_ENV = "PI_SUBAGENT_ENV_DENY";

const VOLATILE_SHELL_ENV_KEYS = ["OLDPWD", "PWD", "SHLVL", "_"] as const;

export function parseDenyEnvList(raw: string | undefined) {
	const names: string[] = [];

	for (const token of (raw ?? "").split(/[,\n]/)) {
		const name = token.trim();

		if (name && !names.includes(name)) names.push(name);
	}

	return names;
}

export function resolveDenyEnvPatterns(
	agentDenyEnv: string | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
) {
	const patterns = [...parseDenyEnvList(agentDenyEnv), ...parseDenyEnvList(env[ENV_DENY_ENV])];

	return [...new Set(patterns)];
}

export function envNameMatchesPattern(name: string, pattern: string) {
	if (!pattern.includes("*")) return name === pattern;
	const segments = pattern.split("*");
	let cursor = 0;

	for (let index = 0; index < segments.length; index++) {
		const segment = segments[index];

		if (index === 0) {
			if (!name.startsWith(segment)) return false;
			cursor = segment.length;
			continue;
		}

		if (index === segments.length - 1) {
			return name.slice(cursor).endsWith(segment);
		}

		const found = name.indexOf(segment, cursor);

		if (found === -1) return false;
		cursor = found + segment.length;
	}

	return true;
}

export function filterDeniedEnv(env: Record<string, string>, patterns: string[]) {
	return Object.fromEntries(
		Object.entries(env).filter(([key]) => !patterns.some((pattern) => envNameMatchesPattern(key, pattern))),
	);
}

export function stripVolatileShellEnv(env: Record<string, string>) {
	const volatileKeys: readonly string[] = VOLATILE_SHELL_ENV_KEYS;

	return Object.fromEntries(Object.entries(env).filter(([key]) => !volatileKeys.includes(key)));
}

export function buildParentEnvSnapshot(
	env: Record<string, string | undefined> = process.env,
	denyPatterns: string[] = [],
) {
	const present = Object.fromEntries(
		Object.entries(env).filter(
			(entry): entry is [string, string] => entry[1] !== undefined && !LAUNCHER_ONLY_VARIABLES.includes(entry[0]),
		),
	);

	return stripVolatileShellEnv(filterDeniedEnv(present, denyPatterns));
}
