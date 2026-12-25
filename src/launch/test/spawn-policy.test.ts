import { afterEach, assert, buildPreparedLaunch, describe, it } from "../../../test/support/index.ts";
import { isolateAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";
import { getBaseSubagentEnvVars } from "../../../test/support/launch-plans.ts";
import { parseSpawnEnv } from "../../launch-contract/child-launch-env.ts";
import { resolveSpawnPolicy, type SpawnPolicyInput } from "../spawn-policy.ts";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { resetSubagentState } from "../../../test/support/running-subagents.ts";

isolateAmbientSpawnGrant();

function resolvePolicy(overrides: Partial<SpawnPolicyInput> = {}) {
	return resolveSpawnPolicy({
		callerAgent: "caller",
		targetAgent: "target",
		callerBudget: null,
		callerSpawnable: true,
		targetSpawning: true,
		targetSpawnDepth: undefined,
		targetSpawnWidth: undefined,
		targetVisibleTo: ["all"],
		envDepthCeiling: null,
		envWidthCeiling: null,
		...overrides,
	});
}

function preparedEnv(agentDefs: AgentDefaults | null) {
	return getBaseSubagentEnvVars(
		buildPreparedLaunch({
			agentDefs,
			sessionFile: "parent.jsonl",
			subagentSessionFile: "child.jsonl",
		}),
		{ agent: "target", name: "child", task: "task", title: "Child task" },
		() => "lineage-only",
	);
}

void describe("spawn policy", () => {
	afterEach(() => {
		resetSubagentState();
	});

	void it("decrements the caller budget and stops nested spawning at zero", () => {
		const cases: Array<{ name: string; input: Partial<SpawnPolicyInput>; childBudget: number | null }> = [
			{
				name: "root to A",
				input: { callerAgent: null, targetAgent: "agent-a", targetSpawnDepth: 1 },
				childBudget: 1,
			},
			{ name: "A(1) to B", input: { callerBudget: 1, targetSpawnDepth: 1 }, childBudget: null },
			{ name: "A(2) to B(2)", input: { callerBudget: 2, targetSpawnDepth: 2 }, childBudget: 1 },
			{ name: "environment ceiling wins", input: { targetSpawnDepth: 5, envDepthCeiling: 2 }, childBudget: 2 },
			{ name: "caller budget wins", input: { callerBudget: 2, targetSpawnDepth: 5 }, childBudget: 1 },
		];

		for (const testCase of cases) {
			assert.equal(resolvePolicy(testCase.input).childBudget, testCase.childBudget, testCase.name);
		}

		const cycleEdge = resolvePolicy({
			callerAgent: "agent-a",
			callerBudget: 1,
			targetAgent: "agent-b",
			targetSpawnDepth: 1,
		});

		assert.equal(cycleEdge.allowed, true);
		assert.equal(cycleEdge.childBudget, null);
		const exhausted = resolvePolicy({ callerBudget: 0 });
		assert.equal(exhausted.allowed, false);
		assert.match(exhausted.reason ?? "", /budget is exhausted/);
	});

	void it("denies a target outside the caller spawnable list", () => {
		assert.equal(resolvePolicy({ callerSpawnable: ["agent-b"], targetAgent: "agent-b" }).allowed, true);
		const rejected = resolvePolicy({ callerSpawnable: ["agent-b"], targetAgent: "agent-c" });
		assert.equal(rejected.allowed, false);
		assert.match(rejected.reason ?? "", /whitelist does not include target agent "agent-c"/);
		assert.equal(resolvePolicy({ callerSpawnable: true, targetAgent: "agent-c" }).allowed, true);
	});

	void it("applies target visibility from the caller side", () => {
		assert.equal(resolvePolicy({ callerAgent: null, targetVisibleTo: ["all"] }).allowed, true);
		const rootOnly = resolvePolicy({ callerAgent: "child", targetVisibleTo: ["root"] });
		assert.equal(rootOnly.allowed, false);
		assert.match(rootOnly.reason ?? "", /visible-to policy does not include this caller/);
		assert.equal(resolvePolicy({ callerAgent: null, targetVisibleTo: ["root"] }).allowed, true);
		assert.equal(resolvePolicy({ callerAgent: "agent-a", targetVisibleTo: ["agent-a"] }).allowed, true);
		assert.equal(resolvePolicy({ callerAgent: "agent-a", targetVisibleTo: ["root", "agent-a"] }).allowed, true);
		assert.equal(resolvePolicy({ callerAgent: "agent-b", targetVisibleTo: ["agent-a"] }).allowed, false);
	});

	void it("clamps width and represents an unlimited width as null", () => {
		assert.equal(resolvePolicy({ targetSpawnWidth: 5, envWidthCeiling: 3 }).effectiveWidth, 3);
		assert.equal(resolvePolicy({ targetSpawnWidth: 3, envWidthCeiling: 5 }).effectiveWidth, 3);
		assert.equal(resolvePolicy({ targetSpawnWidth: 20 }).effectiveWidth, 16);
		assert.equal(resolvePolicy().effectiveWidth, 16);
	});

	void it("keeps a child's width at 16 under a raised top-level ceiling", () => {
		process.env.PI_SUBAGENT_MAX_SPAWN_WIDTH = "64";
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "40";

		assert.equal(preparedEnv({ spawning: true }).PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE, "16");
		assert.equal(preparedEnv({ spawning: true, spawnWidth: 40 }).PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE, "16");
		assert.equal(preparedEnv({ spawning: true, spawnWidth: 5 }).PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE, "5");
		assert.equal(resolvePolicy({ callerAgent: null, envWidthCeiling: 64 }).effectiveWidth, 16);
	});

	void it("turns a non-spawning target into a child with no spawn grant", () => {
		const result = resolvePolicy({ targetSpawning: false, targetSpawnDepth: 5 });
		assert.equal(result.allowed, true);
		assert.equal(result.childBudget, null);
		assert.deepEqual(result.spawnableAgents, []);
	});

	void it("parses spawn environment values without throwing on garbage", () => {
		assert.deepEqual(
			parseSpawnEnv({
				PI_SUBAGENT_AGENT: "agent-a",
				PI_SUBAGENT_SPAWN_BUDGET: "2",
				PI_SUBAGENT_SPAWN_DEPTH: "4",
				PI_SUBAGENT_SPAWN_WIDTH: "3",
				PI_SUBAGENT_SPAWNABLE: "agent-b, agent-c",
			}),
			{
				callerAgent: "agent-a",
				callerBudget: 2,
				envDepthCeiling: 4,
				envWidthCeiling: 3,
				callerSpawnable: ["agent-b", "agent-c"],
			},
		);
		assert.deepEqual(parseSpawnEnv({ PI_SUBAGENT_SPAWNABLE: "" }).callerSpawnable, []);
		assert.equal(parseSpawnEnv({ PI_SUBAGENT_SPAWNABLE: "true" }).callerSpawnable, true);
		assert.equal(parseSpawnEnv({}).callerAgent, null);
		assert.equal(parseSpawnEnv({}).callerBudget, null);
		assert.equal(
			parseSpawnEnv({
				PI_SUBAGENT_SPAWN_BUDGET: "garbage",
				PI_SUBAGENT_SPAWN_DEPTH: "nope",
				PI_SUBAGENT_SPAWN_WIDTH: "1.5",
			}).callerBudget,
			0,
		);
		assert.equal(parseSpawnEnv({}).callerSpawnable, true);
	});

	void it("writes computed budget and spawnable values over frontmatter env values", () => {
		process.env.PI_SUBAGENT_AGENT = "agent-a";
		process.env.PI_SUBAGENT_SPAWN_BUDGET = "0";
		process.env.PI_SUBAGENT_SPAWN_DEPTH = "4";
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "3";
		process.env.PI_SUBAGENT_SPAWNABLE = "all";

		const env = preparedEnv({
			spawning: true,
			env: [
				"FOO=bar",
				"PI_SUBAGENT_SPAWN_BUDGET=99",
				"PI_SUBAGENT_SPAWNABLE=agent-c",
				"PI_SUBAGENT_SPAWN_DEPTH=99",
				"PI_SUBAGENT_SPAWN_WIDTH=99",
			].join("\n"),
		});

		assert.equal(env.FOO, "bar");
		assert.equal(env.PI_SUBAGENT_SPAWN_BUDGET, "0");
		assert.equal(env.PI_SUBAGENT_SPAWNABLE, "true");
		assert.equal(env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE, "3");
		assert.equal(env.PI_SUBAGENT_SPAWN_DEPTH, undefined);
		assert.equal(env.PI_SUBAGENT_SPAWN_WIDTH, undefined);
	});

	void it("uses a child effective width over the inherited operator ceiling", () => {
		assert.equal(
			parseSpawnEnv({
				PI_SUBAGENT_AGENT: "agent-a",
				PI_SUBAGENT_SPAWN_WIDTH: "9",
				PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "3",
			}).envWidthCeiling,
			3,
		);
		assert.equal(
			parseSpawnEnv({
				PI_SUBAGENT_SPAWN_WIDTH: "9",
				PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "3",
			}).envWidthCeiling,
			9,
		);
	});

	void it("always writes zero budget and an empty spawnable list for non-spawning targets", () => {
		delete process.env.PI_SUBAGENT_SPAWN_BUDGET;
		delete process.env.PI_SUBAGENT_SPAWNABLE;
		const env = preparedEnv({ spawning: false });
		assert.equal(env.PI_SUBAGENT_SPAWN_BUDGET, "0");
		assert.equal(env.PI_SUBAGENT_SPAWNABLE, "");
	});
});
