import { assert, describe, it } from "../support/index.ts";
import { getShellReadyDelayMs } from "../../src/wiring.ts";
import { buildPiPromptArgs } from "../../src/session/session-files.ts";

void describe("launch helpers", () => {
	void it("uses a configurable shell-ready delay", () => {
		delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
		assert.equal(getShellReadyDelayMs(), 500);

		process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "2500";
		assert.equal(getShellReadyDelayMs(), 2500);

		process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "nope";
		assert.equal(getShellReadyDelayMs(), 500);
	});

	void it("inserts a separator before skill prompts for artifact-backed launches", () => {
		assert.deepEqual(buildPiPromptArgs(["debugger", "pua"], "@/tmp/task.md", false), [
			"",
			"/skill:debugger",
			"/skill:pua",
			"@/tmp/task.md",
		]);
		assert.deepEqual(buildPiPromptArgs(["debugger"], "do work", true), ["/skill:debugger", "do work"]);
		assert.deepEqual(buildPiPromptArgs(["research"], "@/tmp/fork-task.md", true), [
			"",
			"/skill:research",
			"@/tmp/fork-task.md",
		]);
		assert.deepEqual(buildPiPromptArgs([], "@/tmp/task.md", true), ["", "@/tmp/task.md"]);
	});
});
