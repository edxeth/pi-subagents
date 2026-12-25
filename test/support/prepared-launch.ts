import type { PreparedSubagentLaunch } from "../../src/launch/prep.ts";
import { launchSpawnPolicy } from "../../src/launch/spawn-policy.ts";
import type { ResolvedSubagentRuntimePaths } from "../../src/launch/process/runtime-paths.ts";

interface PreparedLaunchOverrides extends Partial<Omit<PreparedSubagentLaunch, "runtimePaths">> {
	runtimePaths?: Partial<ResolvedSubagentRuntimePaths>;
}

export function buildPreparedLaunch({ runtimePaths, ...overrides }: PreparedLaunchOverrides = {}) {
	const launch: PreparedSubagentLaunch = {
		agentDefs: null,
		denySet: new Set<string>(),
		projectTrusted: false,
		spawnPolicy: launchSpawnPolicy("tester", overrides.agentDefs ?? null),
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

	return launch;
}
