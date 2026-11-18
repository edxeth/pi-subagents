import { formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";
import { assert, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { subagentDoneExtension } from "../../../test/support/project.ts";
import { beforeAgentStartEvent, legacyBeforeAgentStartEvent } from "../../../test/tools/extension-events.ts";
import { SUBAGENT_ROLE_NOTE } from "../child-system-prompt.ts";

function skill(name: string, disableModelInvocation = false): Skill {
	return {
		name,
		description: `${name} description.`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		sourceInfo: {
			path: `/skills/${name}`,
			source: "local",
			scope: "project",
			origin: "top-level",
			baseDir: `/skills/${name}`,
		},
		disableModelInvocation,
	};
}

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
	const previous: Record<string, string | undefined> = {};

	for (const [key, value] of Object.entries(env)) {
		previous[key] = process.env[key];

		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}

	try {
		return fn();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** The real child extension with its `before_agent_start` contract, driven through a recorder. */
function loadRecorder(): ExtensionRecorder {
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	return recorder;
}

function run(
	recorder: ExtensionRecorder,
	systemPrompt: string,
	skills: Skill[],
	env: Record<string, string | undefined> = {},
	selectedTools?: string[],
) {
	return withEnv(env, () =>
		recorder.emitAndCollect(legacyBeforeAgentStartEvent(systemPrompt, { skills, selectedTools }), extensionContext()),
	);
}

/** A Pi < 0.86 result whose skills block stayed as it was: the prompt changes only by the role note at its end. */
function withRoleNote(systemPrompt: string) {
	return [{ systemPrompt: `${systemPrompt}\n\n${SUBAGENT_ROLE_NOTE}` }];
}

/** The rewritten system prompt the recorder's `before_agent_start` run produced. */
function promptOf(result: Awaited<ReturnType<typeof run>>): string | undefined {
	const last = result.at(-1);

	return last && "systemPrompt" in last ? last.systemPrompt : undefined;
}

/** Run the child handler on a structured event and keep the event to inspect its options. */
async function runStructured(
	skills: Skill[],
	env: Record<string, string | undefined>,
	options: { selectedTools?: string[] } = {},
) {
	const event = beforeAgentStartEvent("Rendered by Pi from the options.", { skills, ...options });
	const results = await withEnv(env, () => loadRecorder().emitAndCollect(event, extensionContext()));

	return { event, results };
}

void describe("child skill visibility with structured prompt options (Pi >= 0.86)", () => {
	void it("corrects the structured skill list and leaves rendering to Pi", async () => {
		const skills = [skill("tdd"), skill("context7", true), skill("torpathy")];

		const { event, results } = await runStructured(
			skills,
			{ PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto, torpathy=manual" },
			// A codemode child whose read tool is hidden: Pi picks the wording.
			{ selectedTools: ["read", "codemode"] },
		);

		assert.deepEqual(results, [undefined], "the prompt is not forced");
		const advertised = event.systemPromptOptions.skills.filter((item) => !item.disableModelInvocation);
		assert.deepEqual(
			advertised.map((item) => item.name),
			["tdd", "context7"],
		);
		assert.equal(formatSkillsForPrompt(event.systemPromptOptions.skills).match(/The following skills/g)?.length, 1);
	});
});

void describe("child skill visibility rewrite (Pi < 0.86 pre-assembled prompt)", () => {
	void it("advertises an =auto skill that upstream frontmatter hides", async () => {
		const skills = [skill("tdd"), skill("context7", true)];
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto" });

		assert.ok(promptOf(result)?.includes("<name>context7</name>"), "context7 must be advertised");
		assert.ok(promptOf(result)?.includes("<name>tdd</name>"), "tdd stays advertised");
		assert.ok(promptOf(result)?.startsWith("Base prompt."), "prefix is preserved");
	});

	void it("hides an =manual skill that upstream frontmatter shows", async () => {
		const skills = [skill("tdd"), skill("torpathy")];
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "torpathy=manual" });

		assert.ok(!promptOf(result)?.includes("<name>torpathy</name>"), "torpathy must be hidden");
		assert.ok(promptOf(result)?.includes("<name>tdd</name>"), "tdd stays advertised");
	});

	void it("removes the whole skills section when every advertised skill is manual", async () => {
		const skills = [skill("tdd"), skill("torpathy", true)];
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "tdd=manual" });

		assert.ok(!promptOf(result)?.includes("<available_skills>"), "block is removed entirely");
		assert.ok(!promptOf(result)?.includes("The following skills"), "intro lines are removed");
		assert.ok(promptOf(result)?.startsWith("Base prompt."), "prefix is preserved");
	});

	void it("inserts the skills section when no skill was advertised upstream", async () => {
		const skills = [skill("context7", true)];
		const recorder = loadRecorder();

		const result = await run(recorder, "Base prompt.", skills, { PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto" });

		assert.ok(promptOf(result)?.includes("<available_skills>"), "block is inserted");
		assert.ok(promptOf(result)?.includes("<name>context7</name>"), "context7 is advertised");
	});

	void it("changes nothing but the role note without annotations or with no-op annotations", async () => {
		const skills = [skill("tdd")];
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;

		const recorder = loadRecorder();

		const untouched = await recorder.emitAndCollect(
			beforeAgentStartEvent(systemPrompt, { skills }),
			extensionContext(),
		);

		assert.deepEqual(untouched, [undefined]);

		assert.deepEqual(
			await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "tdd=auto" }),
			withRoleNote(systemPrompt),
		);
	});

	void it("only adds the role note when Pi passes no prompt options at all", async () => {
		const recorder = loadRecorder();
		const event = legacyBeforeAgentStartEvent("Base prompt.");
		// The extension reads the options defensively because very old Pi omits them.
		Reflect.deleteProperty(event, "systemPromptOptions");

		const result = await withEnv({ PI_SUBAGENT_SKILL_VISIBILITY: "tdd=manual" }, () =>
			recorder.emitAndCollect(event, extensionContext()),
		);

		assert.deepEqual(result, withRoleNote("Base prompt."));
	});

	void it("ignores annotations for skills that are not loaded", async () => {
		const skills = [skill("tdd")];
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, {
			PI_SUBAGENT_SKILL_VISIBILITY: "stale-skill=auto, tdd=manual",
		});

		assert.ok(!promptOf(result)?.includes("<name>tdd</name>"));
		assert.ok(!promptOf(result)?.includes("stale-skill"));
	});

	void it("ignores malformed child visibility tokens while applying valid ones", async () => {
		const skills = [skill("context7", true), skill("tdd"), skill("bad", true), skill("aut", true)];
		const recorder = loadRecorder();

		const result = await run(recorder, "Base prompt.", skills, {
			PI_SUBAGENT_SKILL_VISIBILITY: ", malformed, auto, =auto, bad=banana, context7=auto",
		});

		assert.ok(promptOf(result)?.includes("<name>context7</name>"));
		assert.ok(promptOf(result)?.includes("<name>tdd</name>"));
		assert.ok(!promptOf(result)?.includes("<name>bad</name>"));
		assert.ok(!promptOf(result)?.includes("<name>aut</name>"));
		assert.equal(skills.find((item) => item.name === "context7")?.disableModelInvocation, false);
		assert.equal(skills.find((item) => item.name === "bad")?.disableModelInvocation, true);
		assert.equal(skills.find((item) => item.name === "aut")?.disableModelInvocation, true);
	});

	void it("ignores a child visibility spec made entirely of malformed tokens", async () => {
		const skills = [skill("context7", true)];
		const recorder = loadRecorder();

		const result = await run(recorder, "Base prompt.", skills, {
			PI_SUBAGENT_SKILL_VISIBILITY: "malformed, =auto, bad=banana",
		});

		assert.deepEqual(result, withRoleNote("Base prompt."));
		assert.equal(skills[0]?.disableModelInvocation, true);
	});

	void it("keeps the prompt unchanged when annotations arrive without a structured skill list", async () => {
		const recorder = loadRecorder();

		const result = await withEnv({ PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto" }, () =>
			recorder.emitAndCollect(beforeAgentStartEvent("Base prompt."), extensionContext()),
		);

		assert.deepEqual(result, [undefined]);
	});

	void it("falls back to swapping the tagged block when the prompt drifted from the loaded skills", async () => {
		const skills = [skill("tdd"), skill("context7", true)];
		const stalePrompt = `Base prompt.\n${formatSkillsForPrompt([skill("tdd")])}`;
		const recorder = loadRecorder();

		const result = await run(recorder, stalePrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto" });

		assert.ok(promptOf(result)?.includes("<name>context7</name>"));
		assert.ok(promptOf(result)?.includes("<name>tdd</name>"));
		assert.equal(promptOf(result)?.match(/<available_skills>/g)?.length, 1);
	});

	void it("rewrites every drifted skills section, not just the first", async () => {
		const skills = [skill("tdd"), skill("torpathy")];
		const staleSection = formatSkillsForPrompt([skill("context7")], "bash");
		const systemPrompt = `Base prompt.${staleSection}\nTail.${staleSection}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "torpathy=manual" }, [
			"bash",
		]);

		assert.equal(promptOf(result)?.match(/<available_skills>/g)?.length, 2);
		assert.ok(!promptOf(result)?.includes("<name>torpathy</name>"), "torpathy must be hidden in every copy");
		assert.equal(promptOf(result)?.match(/<name>tdd<\/name>/g)?.length, 2);
	});

	void it("applies the rewrite before the append-system prompt and the role note", async () => {
		const skills = [skill("context7", true)];
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, {
			PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto",
			PI_SUBAGENT_APPEND_SYSTEM_PROMPT: "Extra instructions.",
		});

		assert.ok(promptOf(result)?.includes("<name>context7</name>"));
		assert.ok(promptOf(result)?.endsWith(`Extra instructions.\n\n${SUBAGENT_ROLE_NOTE}`));
	});

	void it("inserts a bash-worded block for a bash-only child", async () => {
		const skills = [skill("tdd"), skill("context7", true)];
		const recorder = loadRecorder();

		const result = await run(recorder, "Base prompt.", skills, { PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto" }, [
			"bash",
		]);

		assert.ok(promptOf(result)?.includes("<available_skills>"), "block is inserted");
		assert.ok(promptOf(result)?.includes("<name>context7</name>"), "context7 is advertised");
		assert.ok(
			promptOf(result)?.includes("Use bash to load a skill's file"),
			"bash-only child keeps pi 0.85's bash wording",
		);
		assert.ok(!promptOf(result)?.includes("Use the read tool"), "a child without read must not be told to use read");
		assert.equal(skills.find((s) => s.name === "context7")?.disableModelInvocation, false);
	});

	void it("swaps the native bash-worded block byte-identically", async () => {
		const skills = [skill("tdd"), skill("torpathy")];
		// Pi >= 0.85.0 renders this block itself for a bash-only child.
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills, "bash")}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "torpathy=manual" }, [
			"bash",
		]);

		assert.ok(!promptOf(result)?.includes("<name>torpathy</name>"), "torpathy must be hidden");
		assert.ok(promptOf(result)?.includes("<name>tdd</name>"), "tdd stays advertised");
		assert.ok(
			promptOf(result)?.includes("Use bash to load a skill's file"),
			"the swap must preserve the native bash wording",
		);
		assert.equal(promptOf(result)?.match(/Base prompt\./g)?.length, 1);
	});

	void it("rewrites every duplicate native section, not just the first", async () => {
		const skills = [skill("tdd"), skill("torpathy")];
		// Chained prompt extensions or composed custom prompts can carry the
		// same native section twice; =manual must hold in every copy.
		const section = formatSkillsForPrompt(skills, "bash");
		const systemPrompt = `Base prompt.\n${section}\nTail.\n${section}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "torpathy=manual" }, [
			"bash",
		]);

		assert.ok(!promptOf(result)?.includes("<name>torpathy</name>"), "torpathy must be hidden in every copy");
		assert.equal(promptOf(result)?.match(/<available_skills>/g)?.length, 2);
		assert.ok(promptOf(result)?.includes("<name>tdd</name>"));
	});

	void it("corrects the structured skill list without a block when no native file-read tool is available", async () => {
		const skills = [skill("tdd"), skill("torpathy")];
		const recorder = loadRecorder();

		const result = await run(recorder, "Base prompt.", skills, { PI_SUBAGENT_SKILL_VISIBILITY: "torpathy=manual" }, [
			"exec_command",
		]);

		assert.deepEqual(result, withRoleNote("Base prompt."));
		assert.equal(skills.find((s) => s.name === "torpathy")?.disableModelInvocation, true);
		assert.equal(skills.find((s) => s.name === "tdd")?.disableModelInvocation, false);
	});

	void it("swaps an existing exact section even without a native file-read tool", async () => {
		const skills = [skill("tdd"), skill("torpathy")];
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "torpathy=manual" }, [
			"exec_command",
		]);

		const prompt = promptOf(result);
		assert.ok(prompt);
		assert.ok(prompt.includes("<name>tdd</name>"));
		assert.ok(!prompt.includes("<name>torpathy</name>"));
	});

	void it("keeps the annotation applied on every turn against pi's cached base prompt", async () => {
		const skills = [skill("tdd"), skill("context7", true)];
		// Pi passes the same cached base-prompt string and the same skill
		// objects on every turn of the session.
		const basePrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();
		const env = { PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto" };

		const turn1 = await run(recorder, basePrompt, skills, env);
		const turn2 = await run(recorder, basePrompt, skills, env);

		assert.ok(promptOf(turn1)?.includes("<name>context7</name>"));
		assert.ok(promptOf(turn2)?.includes("<name>context7</name>"), "turn 2 must not fall back to the stale base");
	});

	void it("keeps =manual applied on turn 2 when append-system is composed", async () => {
		const skills = [skill("tdd"), skill("torpathy")];
		const basePrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();

		const env = {
			PI_SUBAGENT_SKILL_VISIBILITY: "torpathy=manual",
			PI_SUBAGENT_APPEND_SYSTEM_PROMPT: "Extra instructions.",
		};

		for (const turn of [await run(recorder, basePrompt, skills, env), await run(recorder, basePrompt, skills, env)]) {
			assert.ok(!promptOf(turn)?.includes("<name>torpathy</name>"), "torpathy must stay hidden");
			assert.ok(promptOf(turn)?.includes("<name>tdd</name>"));
			assert.ok(promptOf(turn)?.endsWith(`Extra instructions.\n\n${SUBAGENT_ROLE_NOTE}`));
		}
	});

	void it("still rewrites the prompt when read is explicitly selected", async () => {
		const skills = [skill("tdd"), skill("context7", true)];
		const systemPrompt = `Base prompt.\n${formatSkillsForPrompt(skills)}`;
		const recorder = loadRecorder();

		const result = await run(recorder, systemPrompt, skills, { PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto" }, [
			"read",
			"bash",
		]);

		assert.ok(promptOf(result)?.includes("<name>context7</name>"));
	});

	void it("prefers read wording when both native file-read tools are selected", async () => {
		const skills = [skill("context7", true)];
		const recorder = loadRecorder();

		const result = await run(recorder, "Base prompt.", skills, { PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto" }, [
			"bash",
			"read",
		]);

		assert.ok(promptOf(result)?.includes("Use the read tool to load a skill's file"));
		assert.ok(!promptOf(result)?.includes("Use bash to load a skill's file"));
	});

	void it("does not append an empty section when a manual skill is absent from the prompt", async () => {
		const skills = [skill("torpathy")];
		const recorder = loadRecorder();

		const result = await run(recorder, "Base prompt.", skills, { PI_SUBAGENT_SKILL_VISIBILITY: "torpathy=manual" }, [
			"bash",
		]);

		assert.deepEqual(result, withRoleNote("Base prompt."));
		assert.equal(skills[0]?.disableModelInvocation, true);
	});

	void it("inserts the corrected block and keeps append-system for a bash-only child", async () => {
		const skills = [skill("tdd"), skill("context7", true)];
		const recorder = loadRecorder();

		const result = await run(
			recorder,
			"Base prompt.",
			skills,
			{
				PI_SUBAGENT_SKILL_VISIBILITY: "context7=auto",
				PI_SUBAGENT_APPEND_SYSTEM_PROMPT: "Extra instructions.",
			},
			["bash"],
		);

		assert.ok(promptOf(result)?.includes("<name>context7</name>"));
		assert.ok(promptOf(result)?.includes("Use bash to load a skill's file"));
		assert.ok(promptOf(result)?.endsWith(`Extra instructions.\n\n${SUBAGENT_ROLE_NOTE}`));
	});
});
