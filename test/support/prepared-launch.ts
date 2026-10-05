import type { PreparedSubagentLaunch } from "../../src/launch/prep.ts";
import type { ResolvedSubagentRuntimePaths } from "../../src/launch/runtime-paths.ts";

interface PreparedLaunchOverrides extends Partial<Omit<PreparedSubagentLaunch, "runtimePaths">> {
	runtimePaths?: Partial<ResolvedSubagentRuntimePaths>;
}

/**
 * A complete prepared launch for tests that feed launch builders directly.
 * Every required field has a neutral value; pass only the fields the test is about.
 * Runtime paths merge field by field, every other override replaces the default.
 */
export function buildPreparedLaunch({
	runtimePaths,
	...overrides
}: PreparedLaunchOverrides = {}): PreparedSubagentLaunch {
	return {
		agentDefs: null,
		denySet: new Set<string>(),
		runtimePaths: {
			rawCwd: null,
			cwdBase: "/parent",
			effectiveCwd: null,
			localAgentConfigDir: null,
			effectiveAgentConfigDir: "/agent-config",
			targetCwdForSession: "/parent",
			sessionDir: "/sessions",
			...runtimePaths,
		},
		subagentSessionFile: "child.jsonl",
		sessionFile: "parent.jsonl",
		skillLaunchPlan: {
			availability: { mode: "all" },
			injectNames: [],
			injectSkills: [],
			betterSkillsActive: false,
			launchArgs: [],
			visibilitySpec: "",
		},
		identity: "",
		identityInSystemPrompt: false,
		...overrides,
	};
}
