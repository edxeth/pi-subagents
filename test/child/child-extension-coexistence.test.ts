import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import { loadRegisteredToolNames } from "../support/extension-load.ts";
import { subagentDoneExtension, subagentsExtension } from "../support/project.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

void describe("child and full extension in one Pi session", () => {
	afterEach(() => resetSubagentState());

	for (const order of ["child extension first", "full extension first"] as const) {
		void it(`load together, ${order}`, async () => {
			const dir = createTestDir();
			mkdirSync(join(dir, "agents"), { recursive: true });
			writeFileSync(join(dir, "agents", "worker.md"), "---\nname: worker\ndescription: Worker\n---\n\nWorker body.");
			process.env.PI_CODING_AGENT_DIR = dir;

			const factories =
				order === "child extension first"
					? [subagentDoneExtension, subagentsExtension]
					: [subagentsExtension, subagentDoneExtension];

			const names = await loadRegisteredToolNames(factories, dir);

			for (const name of ["subagent_done", "subagent", "subagent_kill"])
				assert.ok(names.has(name), `${name} registered`);
		});
	}
});
