import { buildBackgroundLaunchPlan } from "../background.ts";
import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	SESSION_HEADER,
	writeFileSync,
} from "../../../test/support/index.ts";
import { getPersistedSessionParityArgsForTest } from "../../../test/support/project.ts";

/**
 * ADR 0006, item 7, and ticket 04: every child can message its parent, with or
 * without `spawning`. Pi 1.4.0 treats a plain `--tools` list as an allowlist
 * that also filters extension tools (`core/agent-session.js`, `_isAllowedTool`),
 * so a narrowed `tools:` list must carry `subagent_message` like `subagent_done`
 * and `subagent_done`. Only `deny-tools` takes it out of the list; `message-to:
 * none`, the off switch, a verifier attempt and the wrap-up run keep the child
 * extension from registering it (test/tools/child-messaging.test.ts).
 */

const SPAWNING_DENIED = ["subagent", "subagent_resume", "subagent_kill"];

/** The value of the first `--tools` argument, split into names. */
function toolsList(args: string[]): string[] {
	const index = args.indexOf("--tools");

	assert.notEqual(index, -1, `no --tools in ${JSON.stringify(args)}`);

	return args[index + 1].split(",");
}

async function backgroundArgs(frontmatter: string[]): Promise<string[]> {
	const cwd = createTestDir();
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "agents", "reader.md"),
		["---", "name: reader", ...frontmatter, "---", "Read."].join("\n"),
	);
	const parentSession = join(cwd, "parent.jsonl");
	writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);

	const plan = await buildBackgroundLaunchPlan(
		{ name: "reader-child", title: "Reader child", task: "Read", agent: "reader" },
		{ cwd, sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "parent-session-id" } },
	);

	return plan.args;
}

function resumeMetadata(denyTools: string[]) {
	return {
		version: 1 as const,
		timestamp: "2026-10-27T00:00:00.000Z",
		name: "reader-child",
		mode: "background" as const,
		sessionMode: "lineage-only" as const,
		parentClosePolicy: "terminate" as const,
		async: true,
		trustProject: false,
		tools: "read, bash",
		denyTools,
		noContextFiles: false,
		noSession: false,
		agentConfigDir: "/tmp",
		cwd: "/tmp",
		boundarySystemPrompt: false,
	};
}

void describe("subagent_message in a narrowed non-spawning child's tools allowlist (ticket 04)", () => {
	void it("a background launch keeps subagent_message and leaves the spawning tools out", async () => {
		const tools = toolsList(await backgroundArgs(["tools: read, bash", "spawning: false"]));

		assert.deepEqual(tools, ["read", "bash", "subagent_done", "subagent_message", "subagent_wait_answer"]);
	});

	void it("a background launch drops subagent_message when deny-tools names it", async () => {
		const tools = toolsList(await backgroundArgs(["tools: read, bash", "deny-tools: subagent_message"]));

		assert.equal(tools.includes("subagent_message"), false);
	});

	void it("a resume from persisted metadata keeps subagent_message, and deny-tools still removes it", async () => {
		const resumed = await getPersistedSessionParityArgsForTest(resumeMetadata(SPAWNING_DENIED), "background", false);

		const denied = await getPersistedSessionParityArgsForTest(
			resumeMetadata([...SPAWNING_DENIED, "subagent_message"]),
			"background",
			false,
		);

		assert.deepEqual(toolsList(resumed), ["read", "bash", "subagent_done", "subagent_message", "subagent_wait_answer"]);
		assert.equal(toolsList(denied).includes("subagent_message"), false);
	});
});
