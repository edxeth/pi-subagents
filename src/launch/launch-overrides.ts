import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { SubagentParamsInput } from "../types.ts";
import { parseEnvString } from "./env.ts";
import type { PreparedSubagentLaunch } from "./prep.ts";
import { resolveSubagentCwd } from "./runtime-paths.ts";

/**
 * Internal, runtime-only launch overrides applied ON TOP of the frozen launch
 * blueprint. They never take part in blueprint resolution: definitions,
 * capabilities, skills, and session paths are always resolved against the
 * SOURCE cwd so every candidate of a fan-out shares one blueprint.
 */
export interface LaunchRuntimeOverrides {
	/** Absolute or source-relative directory the child process runs in. */
	forcedCwd?: string;
	/** Env additions that win over frontmatter `env` on collision (warned). */
	launchEnv?: Record<string, string>;
	/** The child session file, chosen by the caller before planning (a verified fan-out attempt's child id comes from its name). */
	sessionFile?: string;
}

/**
 * Remove the internal override fields from model-callable tool input. The
 * subagent tool schema does not advertise them, but a caller that smuggles
 * extra JSON properties through must not reach the privileged launch path.
 */
export function stripInternalLaunchOverrides(params: Partial<SubagentParamsInput>): Partial<SubagentParamsInput> {
	if (params.forcedCwd === undefined && params.launchEnv === undefined && params.sessionFile === undefined) {
		return params;
	}

	const { forcedCwd: _forcedCwd, launchEnv: _launchEnv, sessionFile: _sessionFile, ...rest } = params;

	return rest;
}

/**
 * Resolve the forced child cwd against the SOURCE cwd. Internal callers pass
 * absolute worktree paths; relative values are still resolved defensively.
 */
export function resolveForcedChildCwd(overrides: LaunchRuntimeOverrides, sourceCwd: string): string | undefined {
	if (!overrides.forcedCwd) return undefined;

	return resolveSubagentCwd(overrides.forcedCwd, sourceCwd);
}

/** Frontmatter env keys that a launchEnv override replaces. */
export function getLaunchEnvCollisions(
	launchEnv: Record<string, string> | undefined,
	frontmatterEnv: string | undefined,
): string[] {
	if (!launchEnv || Object.keys(launchEnv).length === 0) return [];
	const frontmatterKeys = new Set(Object.keys(parseEnvString(frontmatterEnv)));

	return Object.keys(launchEnv)
		.filter((key) => frontmatterKeys.has(key))
		.toSorted();
}

/** Anything `Object.freeze` would need to recurse into: non-array objects (Map and Set included) and arrays. */
const FREEZABLE_SCHEMA = Type.Union([Type.Object({}), Type.Array(Type.Unknown())]);

type Freezable = Static<typeof FREEZABLE_SCHEMA>;

function deepFreeze(value: Freezable): void {
	if (Object.isFrozen(value)) return;
	Object.freeze(value);
	const children: unknown[] = Object.values(value);

	for (const child of children) {
		if (Value.Check(FREEZABLE_SCHEMA, child)) deepFreeze(child);
	}
}

/**
 * Freeze a resolved launch so later runtime overrides cannot mutate the
 * blueprint every candidate of a fan-out must share. Sets and Maps are frozen
 * shallowly (their container); nested plain objects and arrays are frozen
 * recursively.
 */
export function freezeLaunchBlueprint(prepared: PreparedSubagentLaunch): PreparedSubagentLaunch {
	deepFreeze(prepared);

	return prepared;
}
