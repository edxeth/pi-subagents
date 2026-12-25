import { taskPromptArgs } from "../child-pi-args.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";

void describe("taskPromptArgs", () => {
	void it("inserts a separator before the task file of a direct task only", () => {
		assert.deepEqual(taskPromptArgs("@/tmp/task.md", true), ["", "@/tmp/task.md"]);
		assert.deepEqual(taskPromptArgs("@/tmp/task.md", false), ["@/tmp/task.md"]);
	});
});
