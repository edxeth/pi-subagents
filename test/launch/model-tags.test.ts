import { type AgentListEntry, renderAgentListReminder } from "../../src/agents/agent-list.ts";
import { registeredModelCheck } from "../../src/agents/model-refs.ts";
import { buildChildLaunchPlan, normalizeModelRef } from "../../src/launch/child-launch-plan.ts";
import type { StoredSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";
import {
	getPersistedSessionParityArgsForTest,
	resolveResumeLaunchMetadataForInvocationForTest,
} from "../support/project.ts";

/** A registry whose model IDs carry colon tags, one of them ending in a thinking word. */
const taggedRegistry = {
	getAvailable: () => [
		{ provider: "synthetic", id: "engine", reasoning: true },
		{ provider: "synthetic", id: "engine:1017", reasoning: true },
		{ provider: "synthetic", id: "engine:latest", reasoning: true },
		{ provider: "synthetic", id: "engine:high", reasoning: true },
	],
};

function planFor(model: string | undefined, thinking: string | undefined, agentDefs: Record<string, string> = {}) {
	const cwd = createTestDir();

	return buildChildLaunchPlan({
		params: { name: "tagged", task: "run", title: "Tagged model", agent: "tagged", model, thinking },
		agentDefs,
		parentCwd: cwd,
		parentSessionDir: join(cwd, "parent-sessions"),
		modelRegistry: taggedRegistry,
	});
}

function modelOf(plan: Awaited<ReturnType<typeof planFor>>) {
	return { model: plan.effectiveModel, thinking: plan.effectiveThinking, ref: plan.effectiveModelRef };
}

const storedLaunch: StoredSubagentLaunchMetadata = {
	version: 1,
	timestamp: "2026-10-21T00:00:00.000Z",
	name: "tagged",
	mode: "background",
	sessionMode: "lineage-only",
	parentClosePolicy: "terminate",
	async: true,
	model: "synthetic/engine:latest",
	thinking: "low",
	modelRef: "synthetic/engine:latest:low",
	definitionModel: "synthetic/engine:latest",
	definitionThinking: "low",
	allowModelOverride: true,
	denyTools: [],
	noContextFiles: false,
	noSession: false,
	agentConfigDir: "/tmp",
	cwd: "/tmp",
	boundarySystemPrompt: true,
};

void describe("tagged model IDs at launch", () => {
	void it("keeps an agent default tag and applies the agent thinking level", async () => {
		const plan = await planFor(undefined, undefined, { model: "synthetic/engine:latest", thinking: "low" });

		assert.deepEqual(modelOf(plan), {
			model: "synthetic/engine:latest",
			thinking: "low",
			ref: "synthetic/engine:latest:low",
		});
	});

	void it("applies a launch thinking override to a tagged model override", async () => {
		assert.deepEqual(modelOf(await planFor("synthetic/engine:1017", "high")), {
			model: "synthetic/engine:1017",
			thinking: "high",
			ref: "synthetic/engine:1017:high",
		});
	});

	void it("allows a tagged model that allowed-models lists without a thinking level", async () => {
		const plan = await planFor("synthetic/engine:1017", "high", { allowedModels: "synthetic/engine:1017" });

		assert.equal(plan.effectiveModelRef, "synthetic/engine:1017:high");
	});

	void it("rejects a tagged model when allowed-models lists only the untagged model", async () => {
		await assert.rejects(
			() => planFor("synthetic/engine:1017", "high", { allowedModels: "synthetic/engine" }),
			/Model 'synthetic\/engine:1017:high' is not allowed for agent 'tagged'/,
		);
	});

	void it("lets a final thinking suffix on a tagged model win over the thinking value", async () => {
		assert.deepEqual(modelOf(await planFor("synthetic/engine:1017:low", "high")), {
			model: "synthetic/engine:1017",
			thinking: "low",
			ref: "synthetic/engine:1017:low",
		});
	});

	void it("keeps a registered model ID that ends with a thinking word", async () => {
		assert.deepEqual(modelOf(await planFor("synthetic/engine:high", "low")), {
			model: "synthetic/engine:high",
			thinking: "low",
			ref: "synthetic/engine:high:low",
		});
	});

	void it("allows an untagged model at a thinking level when a registered tag has the same text", async () => {
		// `taggedRegistry` holds both `engine` and `engine:high`.
		const plan = await planFor("synthetic/engine", "high", { allowedModels: "synthetic/engine" });

		assert.deepEqual(modelOf(plan), {
			model: "synthetic/engine",
			thinking: "high",
			ref: "synthetic/engine:high",
		});
		await assert.rejects(
			() => planFor("synthetic/engine:high", undefined, { allowedModels: "synthetic/engine" }),
			/Model 'synthetic\/engine:high' is not allowed for agent 'tagged'/,
		);
	});

	void it("never strips a tag when it rebuilds a ref", () => {
		assert.deepEqual(normalizeModelRef("ollama/qwen3:32b", "high"), {
			effectiveModel: "ollama/qwen3:32b",
			effectiveThinking: "high",
			effectiveModelRef: "ollama/qwen3:32b:high",
		});
	});
});

void describe("tagged model IDs in the roster", () => {
	void it("lists a default whose joined ref is another model's ID as split fields that launch the default", async () => {
		const entry: AgentListEntry = {
			name: "collision",
			source: "global",
			mode: "background",
			sessionMode: "lineage-only",
			description: "Collision agent",
			model: "synthetic/engine",
			thinking: "high",
			allowedModels: "synthetic/other",
			spawning: false,
			ownWorktree: false,
			asksParent: true,
			visibleTo: ["all"],
		};

		const roster = renderAgentListReminder([entry], { isKnownModel: registeredModelCheck(taggedRegistry) });

		assert.match(roster, /\n {2}default_model: synthetic\/engine thinking=high\n/);
		assert.match(roster, /\n {2}models: synthetic\/engine thinking=high \| synthetic\/other\n/);
		assert.match(roster, /`provider\/model` goes in `model`, `level` in `thinking`/);

		// Follow the listed fields: the launch must run the agent default, untagged `engine` at `high`.
		const [, model, thinking] = /default_model: (\S+) thinking=(\S+)/.exec(roster) ?? [];

		const plan = await planFor(model, thinking, {
			model: "synthetic/engine",
			thinking: "high",
			allowedModels: "synthetic/other",
		});

		assert.deepEqual(modelOf(plan), { model: "synthetic/engine", thinking: "high", ref: "synthetic/engine:high" });
	});

	void it("keeps the joined default and omits the split rule when no registered ID collides", () => {
		const roster = renderAgentListReminder(
			[
				{
					name: "plain",
					source: "global",
					mode: "background",
					sessionMode: "lineage-only",
					description: "Plain agent",
					model: "synthetic/engine:latest",
					thinking: "low",
					spawning: false,
					ownWorktree: false,
					asksParent: true,
					visibleTo: ["all"],
				},
			],
			{ isKnownModel: registeredModelCheck(taggedRegistry) },
		);

		assert.match(roster, /\n {2}default_model: synthetic\/engine:latest:low\n/);
		assert.doesNotMatch(roster, /thinking=/);
	});
});

void describe("tagged model IDs at resume", () => {
	void it("applies a thinking override to a tagged resume model and passes the tagged ID to Pi intact", async () => {
		const resumed = resolveResumeLaunchMetadataForInvocationForTest(
			{ ...storedLaunch, allowedModels: "synthetic/engine:1017" },
			"synthetic/engine:1017",
			taggedRegistry,
			"high",
		);

		assert.equal(resumed?.model, "synthetic/engine:1017");
		assert.equal(resumed?.thinking, "high");
		assert.equal(resumed?.modelRef, "synthetic/engine:1017:high");
		assert.deepEqual(await getPersistedSessionParityArgsForTest(resumed), [
			"--model",
			"synthetic/engine:1017",
			"--thinking",
			"high",
			"--no-approve",
		]);
	});

	void it("keeps the tagged agent default allowed on resume", () => {
		const resumed = resolveResumeLaunchMetadataForInvocationForTest(
			{ ...storedLaunch, allowedModels: "synthetic/engine:1017" },
			"synthetic/engine:latest:low",
			taggedRegistry,
		);

		assert.equal(resumed?.modelRef, "synthetic/engine:latest:low");
	});

	void it("passes an untagged resume model and its thinking level to Pi as separate flags", async () => {
		const resumed = resolveResumeLaunchMetadataForInvocationForTest(
			{ ...storedLaunch, allowedModels: "synthetic/engine" },
			"synthetic/engine",
			taggedRegistry,
			"high",
		);

		assert.equal(resumed?.model, "synthetic/engine");
		assert.equal(resumed?.modelRef, "synthetic/engine:high");
		assert.deepEqual(await getPersistedSessionParityArgsForTest(resumed), [
			"--model",
			"synthetic/engine",
			"--thinking",
			"high",
			"--no-approve",
		]);
	});

	void it("keeps the stored model when a resume changes only the thinking level", async () => {
		// The stored launch ran untagged `engine` at `high`; its joined ref is also the ID of a registered model.
		const collisionLaunch: StoredSubagentLaunchMetadata = {
			...storedLaunch,
			model: "synthetic/engine",
			thinking: "high",
			modelRef: "synthetic/engine:high",
			allowedModels: "synthetic/engine",
		};

		const resumed = resolveResumeLaunchMetadataForInvocationForTest(collisionLaunch, undefined, taggedRegistry, "low");

		assert.equal(resumed?.model, "synthetic/engine");
		assert.equal(resumed?.thinking, "low");
		assert.equal(resumed?.modelRef, "synthetic/engine:low");
		assert.deepEqual(await getPersistedSessionParityArgsForTest(resumed), [
			"--model",
			"synthetic/engine",
			"--thinking",
			"low",
			"--no-approve",
		]);
	});

	void it("applies a thinking-only resume override over the thinking level of the stored ref", () => {
		const resumed = resolveResumeLaunchMetadataForInvocationForTest(storedLaunch, undefined, taggedRegistry, "high");

		assert.equal(resumed?.model, "synthetic/engine:latest");
		assert.equal(resumed?.modelRef, "synthetic/engine:latest:high");
	});

	void it("rejects a tagged resume model when allowed-models lists only the untagged model", () => {
		assert.throws(
			() =>
				resolveResumeLaunchMetadataForInvocationForTest(
					{ ...storedLaunch, allowedModels: "synthetic/engine" },
					"synthetic/engine:1017",
					taggedRegistry,
					"high",
				),
			/Model 'synthetic\/engine:1017:high' is not allowed for agent 'tagged'/,
		);
	});
});
