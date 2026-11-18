import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import { loadRegisteredToolNames } from "../support/extension-load.ts";
import { resetSubagentStateForTest, subagentDoneExtension, subagentsExtension } from "../support/project.ts";

/**
 * A child whose agent has no `extensions:` list loads the mandatory child extension and, from the agent's extensions
 * folder, the full extension (README "Extensions"). Pi refuses to load an extension that registers a tool name another
 * loaded extension already registered, and the child then fails to start, so the two must never share a tool name.
 * The conflict is a load error, so the session is loaded and never started.
 */
void describe("child and full extension in one Pi session", () => {
	afterEach(() => resetSubagentStateForTest());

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
