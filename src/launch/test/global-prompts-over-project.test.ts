// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DefaultResourceLoader, parseArgs, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createTestDir } from "../../../test/support/fixture-kit.ts";
import { buildAppendSystemInheritancePlan } from "../append-system.ts";
import { getPersistedPromptLaunchArgs } from "../prep.ts";

const INERT_MARKER = "marker:";
const GLOBAL_SYSTEM = `${INERT_MARKER} global SYSTEM.md`;
const GLOBAL_APPEND = `${INERT_MARKER} global APPEND_SYSTEM.md`;
const PROJECT_SYSTEM = `${INERT_MARKER} project .pi/SYSTEM.md`;
const PROJECT_APPEND = `${INERT_MARKER} project .pi/APPEND_SYSTEM.md`;

function fixture(options: { globalFiles: boolean }) {
	const project = createTestDir();
	const agentDir = createTestDir();
	mkdirSync(join(project, ".pi"), { recursive: true });
	writeFileSync(join(project, ".pi", "SYSTEM.md"), PROJECT_SYSTEM);
	writeFileSync(join(project, ".pi", "APPEND_SYSTEM.md"), PROJECT_APPEND);

	if (options.globalFiles) {
		writeFileSync(join(agentDir, "SYSTEM.md"), GLOBAL_SYSTEM);
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), GLOBAL_APPEND);
	}

	return { project, agentDir };
}

async function childPiPrompts(f: ReturnType<typeof fixture>, promptArgs: string[], noContextFiles: boolean) {
	const parsed = parseArgs(promptArgs);

	const loader = new DefaultResourceLoader({
		cwd: f.project,
		agentDir: f.agentDir,
		settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles,
		systemPrompt: parsed.systemPrompt,
		appendSystemPrompt: parsed.appendSystemPrompt,
	});

	await loader.reload();

	return { system: loader.getSystemPrompt(), append: loader.getAppendSystemPrompt() };
}

const CASES = [true, false].flatMap((inheritAppendSystem) =>
	[true, false].map((noContextFiles) => ({ inheritAppendSystem, noContextFiles })),
);

void describe("a trusted project never replaces a child's global system prompts", () => {
	for (const { inheritAppendSystem, noContextFiles } of CASES) {
		const label = `inherit-append-system: ${inheritAppendSystem}, no-context-files: ${noContextFiles}`;

		void it(`keeps the agent dir's SYSTEM.md and APPEND_SYSTEM.md on launch (${label})`, async () => {
			const f = fixture({ globalFiles: true });
			const { promptArgs } = buildAppendSystemInheritancePlan({ agentDir: f.agentDir, inheritAppendSystem });

			const prompts = await childPiPrompts(f, promptArgs, noContextFiles);

			assert.equal(prompts.system, GLOBAL_SYSTEM);
			assert.deepEqual(prompts.append, inheritAppendSystem ? [GLOBAL_APPEND] : []);
		});

		void it(`keeps the agent dir's SYSTEM.md and APPEND_SYSTEM.md on resume (${label})`, async () => {
			const f = fixture({ globalFiles: true });

			const promptArgs = getPersistedPromptLaunchArgs({
				version: 1,
				mode: "background",
				agentConfigDir: f.agentDir,
				inheritAppendSystem,
				noContextFiles,
			});

			const prompts = await childPiPrompts(f, promptArgs, noContextFiles);

			assert.equal(prompts.system, GLOBAL_SYSTEM);
			assert.deepEqual(prompts.append, inheritAppendSystem ? [GLOBAL_APPEND] : []);
		});
	}

	void it("falls back to Pi's built-in base prompt, not the project's, when the agent dir has no prompt files", async () => {
		const f = fixture({ globalFiles: false });
		const { promptArgs } = buildAppendSystemInheritancePlan({ agentDir: f.agentDir, inheritAppendSystem: true });

		const prompts = await childPiPrompts(f, promptArgs, true);

		assert.equal(prompts.system, undefined);
		assert.deepEqual(prompts.append, []);
	});

	void it("lets a replace-mode agent prompt replace the base prompt while keeping the global APPEND_SYSTEM.md", async () => {
		const f = fixture({ globalFiles: true });

		const { promptArgs } = buildAppendSystemInheritancePlan({
			agentDir: f.agentDir,
			inheritAppendSystem: true,
			systemPromptMode: "replace",
			systemPrompt: "Reviewer identity.",
		});

		const prompts = await childPiPrompts(f, promptArgs, true);

		assert.equal(prompts.system, "Reviewer identity.");
		assert.deepEqual(prompts.append, [GLOBAL_APPEND]);
	});
});
