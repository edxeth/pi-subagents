// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPersistedSubagentLaunchMetadata } from "../../src/launch/launch-metadata.ts";
import type { AgentDefaults } from "../../src/agents/definitions.ts";
import type { SkillLaunchPlan } from "../../src/launch/skills.ts";
import type { PreparedSubagentLaunch } from "../../src/launch/prep.ts";
import type { SubagentParamsInput } from "../../src/types.ts";

// Direct tests of the persisted-record builder. Contract sources: the builder's
// doc comments in src/launch/launch-metadata.ts ("Optional fields are omitted,
// never written as undefined, so readers see exactly the facts that were
// decided at launch"; putTruthy/putDefined/putContextWarning/modelSource docs)
// and the src/launch/policy.ts resolver defaults. Field-level serialization is
// a contract: resume/wrap-up readers rebuild child launches from this record.
type PreparedOver = Partial<Omit<PreparedSubagentLaunch, "agentDefs">> & {
	agentDefs?: AgentDefaults | null;
};

const skillPlan: SkillLaunchPlan = {
	availability: { mode: "none" },
	injectNames: [],
	injectSkills: [],
	betterSkillsActive: false,
	launchArgs: [],
	visibilitySpec: "",
};

const prepared = (over: PreparedOver = {}): PreparedSubagentLaunch => ({
	agentDefs: null,
	skillLaunchPlan: skillPlan,
	sessionFile: null,
	subagentSessionFile: "/run/child.jsonl",
	denySet: new Set(["write"]),
	sessionTitle: "s-title",
	identity: "worker",
	identityInSystemPrompt: false,
	runtimePaths: {
		rawCwd: null,
		cwdBase: "/work",
		effectiveCwd: "/work",
		localAgentConfigDir: null,
		effectiveAgentConfigDir: "/cfg",
		targetCwdForSession: "/work",
		sessionDir: "/run",
	},
	...over,
});

const params = (over: Partial<SubagentParamsInput> = {}): SubagentParamsInput => ({
	name: "worker",
	task: "do it",
	title: "Worker",
	agent: "helper",
	...over,
});

void describe("launch metadata serialization", () => {
	void it("writes decided fields and omits undecided optional fields (never undefined)", () => {
		const md = buildPersistedSubagentLaunchMetadata(prepared(), params(), "interactive", "fork", true);
		// always-present launch facts
		assert.equal(md.version, 1);

		assert.ok(!Number.isNaN(Date.parse(md.timestamp)));
		assert.equal(md.name, "worker");
		assert.equal(md.title, "Worker");
		assert.equal(md.agent, "helper");
		assert.equal(md.mode, "interactive");
		assert.equal(md.sessionMode, "fork");
		assert.equal(md.boundarySystemPrompt, true);
		// policy resolver defaults for a null agent definition
		assert.equal(md.parentClosePolicy, "terminate");
		assert.equal(md.reportContextUsage, true);
		assert.equal(md.noContextFiles, false);
		assert.equal(md.noSession, false);
		// `x !== false` fallbacks decide true unless explicitly false
		assert.equal(md.async, true);
		assert.equal(md.allowModelOverride, true);
		assert.deepEqual(md.denyTools, ["write"]);
		assert.equal(md.agentConfigDir, "/cfg");
		assert.equal(md.cwd, "/work");
		// decided-but-falsy record: no optional key is present with an empty value

		for (const [key, value] of Object.entries(md)) {
			assert.notEqual(value, undefined, `key ${key}`);
		}

		assert.equal(md.title, "Worker");
		assert.equal(md.agent, "helper");
		assert.equal(md.sessionTitle, "s-title");
		assert.equal("model" in md, false);
		assert.equal("modelSource" in md, false);
		assert.equal("autoExit" in md, false);
		assert.equal("spawnableAgents" in md, false);
		assert.equal("spawnBudget" in md, false);
		assert.equal("extensions" in md, false);
		assert.equal("contextWarnThreshold" in md, false);
	});

	void it("keeps explicit true async/allowModelOverride decisions true", () => {
		const md = buildPersistedSubagentLaunchMetadata(
			prepared({ agentDefs: { allowModelOverride: true } }),
			params({ async: true }),
			"interactive",
			"fork",
			false,
		);

		assert.equal(md.async, true);
		assert.equal(md.allowModelOverride, true);
	});

	void it("keeps explicit empty decided values: putDefined writes [], putTruthy omits falsy", () => {
		const md = buildPersistedSubagentLaunchMetadata(
			prepared({ effectiveExtensions: [], sessionTitle: "" }),
			params({ title: "", agent: "" }),
			"interactive",
			"fork",
			false,
		);
		// putDefined: assigned whenever decided, including explicit empty values

		assert.deepEqual(md.extensions, []);
		// putTruthy: readers see omitted fields, never empty ones
		assert.equal("sessionTitle" in md, false);
		assert.equal("title" in md, false);
		assert.equal("agent" in md, false);
	});

	void it("resolves modelSource: launch-override, agent, parent, or omitted", () => {
		const override = buildPersistedSubagentLaunchMetadata(
			prepared({ effectiveModel: "/parent" }),
			params({ model: "m1" }),
			"interactive",
			"fork",
			false,
		);

		assert.equal(override.modelSource, "launch-override");

		const viaThinking = buildPersistedSubagentLaunchMetadata(
			prepared({ effectiveModel: "/parent" }),
			params({ thinking: "high" }),
			"interactive",
			"fork",
			false,
		);

		assert.equal(viaThinking.modelSource, "launch-override");

		const fromAgent = buildPersistedSubagentLaunchMetadata(
			prepared({ agentDefs: { model: "/agent" }, effectiveModel: "/parent" }),
			params(),
			"interactive",
			"fork",
			false,
		);

		assert.equal(fromAgent.modelSource, "agent");

		const fromParent = buildPersistedSubagentLaunchMetadata(
			prepared({ effectiveModel: "/parent" }),
			params(),
			"interactive",
			"fork",
			false,
		);

		assert.equal(fromParent.modelSource, "parent");

		const undecided = buildPersistedSubagentLaunchMetadata(prepared(), params(), "interactive", "fork", false);
		assert.equal("modelSource" in undecided, false);
	});

	void it("writes contextWarnStep only alongside its threshold", () => {
		const both = buildPersistedSubagentLaunchMetadata(
			prepared({ agentDefs: { contextWarnThreshold: "80", contextWarnStep: "10" } }),
			params(),
			"interactive",
			"fork",
			false,
		);

		assert.equal(both.contextWarnThreshold, "80");
		assert.equal(both.contextWarnStep, "10");

		const thresholdOnly = buildPersistedSubagentLaunchMetadata(
			prepared({ agentDefs: { contextWarnThreshold: "80" } }),
			params(),
			"interactive",
			"fork",
			false,
		);

		assert.equal(thresholdOnly.contextWarnThreshold, "80");

		assert.equal("contextWarnStep" in thresholdOnly, false);

		const neither = buildPersistedSubagentLaunchMetadata(
			prepared({ agentDefs: { contextWarnStep: "10" } }),
			params(),
			"interactive",
			"fork",
			false,
		);

		assert.equal("contextWarnThreshold" in neither, false);
		assert.equal("contextWarnStep" in neither, false);
	});

	void it("decides autoExit only: always for background, otherwise the agent decision", () => {
		const bg = buildPersistedSubagentLaunchMetadata(prepared(), params(), "background", "fork", false);
		assert.equal(bg.autoExit, true);

		const fgDecided = buildPersistedSubagentLaunchMetadata(
			prepared({ agentAutoExit: false }),
			params(),
			"interactive",
			"fork",
			false,
		);

		assert.equal(fgDecided.autoExit, false);

		const fgUndecided = buildPersistedSubagentLaunchMetadata(prepared(), params(), "interactive", "fork", false);
		assert.equal("autoExit" in fgUndecided, false);
	});

	void it("writes the spawn grant numbers only when a spawn policy was resolved", () => {
		const granted = buildPersistedSubagentLaunchMetadata(
			prepared({ spawnPolicy: { allowed: true, spawnableAgents: ["a"], childBudget: 3, effectiveWidth: 2 } }),
			params(),
			"interactive",
			"fork",
			false,
		);

		assert.deepEqual(granted.spawnableAgents, ["a"]);
		assert.equal(granted.spawnBudget, 3);

		const none = buildPersistedSubagentLaunchMetadata(prepared(), params(), "interactive", "fork", false);
		assert.equal("spawnableAgents" in none, false);
		assert.equal("spawnBudget" in none, false);
	});
});
