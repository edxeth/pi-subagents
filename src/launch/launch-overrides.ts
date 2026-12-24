import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { SubagentParamsInput } from "../types.ts";
import { parseEnvString } from "./process/env.ts";
import type { PreparedSubagentLaunch } from "./prep.ts";
import { resolveSubagentCwd } from "./process/runtime-paths.ts";

export interface LaunchRuntimeOverrides {
	forcedCwd?: string;
	launchEnv?: Record<string, string>;
	sessionFile?: string;
}

export function stripInternalLaunchOverrides(params: Partial<SubagentParamsInput>) {
	if (params.forcedCwd === undefined && params.launchEnv === undefined && params.sessionFile === undefined) {
		return params;
	}

	const { forcedCwd: _forcedCwd, launchEnv: _launchEnv, sessionFile: _sessionFile, ...rest } = params;
	const stripped: Partial<SubagentParamsInput> = rest;

	return stripped;
}

export function resolveForcedChildCwd(overrides: LaunchRuntimeOverrides, sourceCwd: string) {
	if (!overrides.forcedCwd) return undefined;

	return resolveSubagentCwd(overrides.forcedCwd, sourceCwd);
}

export function getLaunchEnvCollisions(
	launchEnv: Record<string, string> | undefined,
	frontmatterEnv: string | undefined,
) {
	if (!launchEnv || Object.keys(launchEnv).length === 0) return [];
	const frontmatterKeys = new Set(Object.keys(parseEnvString(frontmatterEnv)));

	return Object.keys(launchEnv)
		.filter((key) => frontmatterKeys.has(key))
		.toSorted();
}

const FREEZABLE_SCHEMA = Type.Union([Type.Object({}), Type.Array(Type.Unknown())]);

type Freezable = Static<typeof FREEZABLE_SCHEMA>;

function deepFreeze(value: Freezable) {
	if (Object.isFrozen(value)) return;
	Object.freeze(value);
	const children: unknown[] = Object.values(value);

	for (const child of children) {
		if (Value.Check(FREEZABLE_SCHEMA, child)) deepFreeze(child);
	}
}

export function freezeLaunchBlueprint(prepared: PreparedSubagentLaunch) {
	deepFreeze(prepared);

	return prepared;
}
