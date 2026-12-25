import { buildPiPromptArgs } from "../session-files.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

void describe("buildPiPromptArgs", () => {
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
