/**
 * Child environment policy shared by background and interactive launches.
 *
 * Layers, in precedence order (later wins):
 *   1. pane identity   — the herdr-core terminal and terminal type of the pane the child runs in
 *   2. parent snapshot — the launching pi process env, minus denied names and launcher-only switches
 *   3. overrides       — frontmatter `env:` plus PI_* control variables
 *
 * `deny-env` (agent frontmatter) and PI_SUBAGENT_ENV_DENY (parent env) filter
 * layer 2 only. They never strip pane identity or overrides, so they cannot
 * break the launch contract itself. Patterns are exact names or `*` wildcards;
 * patterns that match nothing are silently ignored.
 */

/**
 * Context that belongs to the herdr-core terminal the child runs in, not the parent's: its HC_* variables (such as
 * HC_TERMINAL_ID) and the terminal type it sets.
 */
export const PANE_IDENTITY_ENV_PATTERNS = ["COLORTERM", "HC_*", "TERM"] as const;

/**
 * pi-subagents switches that configure the launching process alone. A child runs its own Pi, with Pi's own bash, so
 * an SDK host's opt-out from the bash takeover (`src/tools/session-bash.ts`) never reaches it.
 */
const LAUNCHER_ONLY_ENV_KEYS = ["PI_SUBAGENT_DISABLE_SESSION_BASH"] as const;

/** Shell-relative bookkeeping that is meaningless outside the shell that set it. */
const VOLATILE_SHELL_ENV_KEYS = ["OLDPWD", "PWD", "SHLVL", "_"] as const;

export function parseDenyEnvList(raw: string | undefined): string[] {
	const names: string[] = [];

	for (const token of (raw ?? "").split(/[,\n]/)) {
		const name = token.trim();

		if (name && !names.includes(name)) names.push(name);
	}

	return names;
}

export function resolveDenyEnvPatterns(
	agentDenyEnv: string | undefined,
	env: { PI_SUBAGENT_ENV_DENY?: string | undefined } = process.env,
): string[] {
	const patterns = [...parseDenyEnvList(agentDenyEnv), ...parseDenyEnvList(env.PI_SUBAGENT_ENV_DENY)];

	return [...new Set(patterns)];
}

/**
 * Match an env name against a pattern where `*` stands for any sequence
 * (including empty). Everything else is compared literally, so names with
 * shell-hostile characters stay plain string data.
 */
export function envNameMatchesPattern(name: string, pattern: string): boolean {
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

export function filterDeniedEnv(env: Record<string, string>, patterns: string[]): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter(([key]) => !patterns.some((pattern) => envNameMatchesPattern(key, pattern))),
	);
}

export function stripVolatileShellEnv(env: Record<string, string>): Record<string, string> {
	const volatileKeys: readonly string[] = VOLATILE_SHELL_ENV_KEYS;

	return Object.fromEntries(Object.entries(env).filter(([key]) => !volatileKeys.includes(key)));
}

/**
 * Extract pane identity from the pane shell's env. Only mux/terminal context is
 * taken; everything else (including secrets) is ignored so the pane's daemon
 * env can never override the parent snapshot.
 */
export function pickPaneIdentityEnv(paneEnv: Record<string, string | undefined>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(paneEnv).filter(
			(entry): entry is [string, string] =>
				Boolean(entry[1]) && PANE_IDENTITY_ENV_PATTERNS.some((pattern) => envNameMatchesPattern(entry[0], pattern)),
		),
	);
}

/** Build the parent env snapshot for capsule transport: denied names, launcher-only switches and shell bookkeeping removed. */
export function buildParentEnvSnapshot(
	env: Record<string, string | undefined> = process.env,
	denyPatterns: string[] = [],
): Record<string, string> {
	const launcherOnly: readonly string[] = LAUNCHER_ONLY_ENV_KEYS;

	const present = Object.fromEntries(
		Object.entries(env).filter(
			(entry): entry is [string, string] => entry[1] !== undefined && !launcherOnly.includes(entry[0]),
		),
	);

	return stripVolatileShellEnv(filterDeniedEnv(present, denyPatterns));
}
