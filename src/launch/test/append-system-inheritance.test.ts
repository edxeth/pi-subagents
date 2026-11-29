// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createTestDir } from "../../../test/support/fixture-kit.ts";
import { buildAppendSystemInheritancePlan, PI_SUBAGENT_APPEND_SYSTEM_PROMPT } from "../append-system.ts";
import { getPersistedPromptLaunchArgs } from "../prep.ts";

const BOUNDARY = "Child boundary instructions.";

function emptyAgentDir() {
	return createTestDir();
}

void describe("APPEND_SYSTEM inheritance launch policy", () => {
	void it("suppresses discovered APPEND_SYSTEM content by default", () => {
		assert.deepEqual(buildAppendSystemInheritancePlan({ agentDir: emptyAgentDir(), inheritAppendSystem: false }), {
			promptArgs: ["--system-prompt", "", "--append-system-prompt", ""],
			env: { [PI_SUBAGENT_APPEND_SYSTEM_PROMPT]: "" },
			agentSystemPrompt: undefined,
		});
	});

	void it("names the agent dir's prompt files when inheritance is enabled, never leaving the choice to Pi's discovery", () => {
		const agentDir = createTestDir();
		writeFileSync(join(agentDir, "SYSTEM.md"), "marker: global system");
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "marker: global append");

		assert.deepEqual(buildAppendSystemInheritancePlan({ agentDir, inheritAppendSystem: true }), {
			promptArgs: [
				"--system-prompt",
				join(agentDir, "SYSTEM.md"),
				"--append-system-prompt",
				join(agentDir, "APPEND_SYSTEM.md"),
			],
			env: { [PI_SUBAGENT_APPEND_SYSTEM_PROMPT]: "" },
			agentSystemPrompt: undefined,
		});
	});

	void it("carries append-mode identity and boundary in the child env when inheritance is enabled", () => {
		assert.deepEqual(
			buildAppendSystemInheritancePlan({
				agentDir: emptyAgentDir(),
				inheritAppendSystem: true,
				systemPromptMode: "append",
				systemPrompt: "Reviewer identity.",
				boundarySystemPrompt: BOUNDARY,
			}),
			{
				promptArgs: ["--system-prompt", "", "--append-system-prompt", ""],
				env: {
					[PI_SUBAGENT_APPEND_SYSTEM_PROMPT]: `Reviewer identity.\n\n${BOUNDARY}`,
				},
				agentSystemPrompt: undefined,
			},
		);
	});

	void it("keeps replace-mode identity native while injecting only additional child text", () => {
		assert.deepEqual(
			buildAppendSystemInheritancePlan({
				agentDir: emptyAgentDir(),
				inheritAppendSystem: true,
				systemPromptMode: "replace",
				systemPrompt: "Reviewer identity.",
				boundarySystemPrompt: BOUNDARY,
			}),
			{
				promptArgs: ["--system-prompt", "Reviewer identity.", "--append-system-prompt", ""],
				env: {
					[PI_SUBAGENT_APPEND_SYSTEM_PROMPT]: BOUNDARY,
				},
				agentSystemPrompt: "Reviewer identity.",
			},
		);
	});

	void it("restores the same policy when resuming child sessions", () => {
		const agentDir = emptyAgentDir();
		process.env.PI_CODING_AGENT_DIR = agentDir;

		try {
			assert.deepEqual(getPersistedPromptLaunchArgs(undefined), ["--system-prompt", "", "--append-system-prompt", ""]);
		} finally {
			delete process.env.PI_CODING_AGENT_DIR;
		}

		assert.deepEqual(
			getPersistedPromptLaunchArgs({
				version: 1,
				mode: "background",
				agentConfigDir: agentDir,
				inheritAppendSystem: true,
				systemPromptMode: "append",
				systemPrompt: "Reviewer identity.",
				boundarySystemPrompt: true,
			}),
			["--system-prompt", "", "--append-system-prompt", ""],
		);
	});

	void it("uses Pi append flags when inheritance is disabled", () => {
		assert.deepEqual(
			buildAppendSystemInheritancePlan({
				agentDir: emptyAgentDir(),
				inheritAppendSystem: false,
				systemPromptMode: "append",
				systemPrompt: "Reviewer identity.",
				boundarySystemPrompt: BOUNDARY,
			}),
			{
				promptArgs: [
					"--system-prompt",
					"",
					"--append-system-prompt",
					"Reviewer identity.",
					"--append-system-prompt",
					BOUNDARY,
				],
				env: { [PI_SUBAGENT_APPEND_SYSTEM_PROMPT]: "" },
				agentSystemPrompt: undefined,
			},
		);
	});
});
