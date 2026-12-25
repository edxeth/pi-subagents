import { buildBackgroundLaunchPlan } from "../background.ts";
import { trustProjectForTest } from "../../../../test/support/project-trust.ts";
import {
	assert,
	ASSISTANT_MSG,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	SESSION_HEADER,
	USER_MSG,
	writeFileSync,
} from "../../../../test/support/index.ts";

async function launchArgs(sessionMode: "fork" | "lineage-only") {
	const cwd = createTestDir();
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "agents", "worker.md"), `---\nname: worker\nsession-mode: ${sessionMode}\n---\nWork.`);
	const parentSession = join(cwd, "parent.jsonl");
	writeFileSync(
		parentSession,
		`${[SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	);

	const { args, taskArg } = await buildBackgroundLaunchPlan(
		{ name: "task-worker", title: "Task worker", task: "Work", agent: "worker" },
		{
			cwd,
			isProjectTrusted: trustProjectForTest(cwd),
			sessionManager: {
				getSessionFile: () => parentSession,
				getSessionId: () => "parent-session-id",
				getLeafId: () => "asst-001",
			},
		},
	);

	return { args, taskArg };
}

void describe("the task file in a child's Pi arguments", () => {
	void it("comes last, after an empty first prompt only in a child that forks this chat", async () => {
		const fork = await launchArgs("fork");
		const fresh = await launchArgs("lineage-only");

		assert.match(fork.taskArg, /^@.*\.md$/);
		assert.deepEqual(fork.args.slice(-2), ["", fork.taskArg]);
		assert.equal(fresh.args.at(-1), fresh.taskArg);
		assert.notEqual(fresh.args.at(-2), "");
	});
});
