import { SessionManager } from "@earendil-works/pi-coding-agent";
import { trustProjectForTest } from "../support/project-trust.ts";
import { parseMessageRule } from "../../src/agents/message-rule-syntax.ts";
import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { buildBackgroundLaunchPlan } from "../../src/launch/process/background.ts";
import { siblingRosterLine } from "../../src/launch/sibling-roster.ts";
import { runningSubagents } from "../../src/child-run/state.ts";
import { bindTopLevelTree, leaveTopLevelTree } from "../../src/messaging/tree/tree-identity.ts";
import { memberIdForInbox } from "../../src/messaging/tree/tree-directory.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	ASSISTANT_MSG,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	SESSION_HEADER,
	USER_MSG,
	writeFileSync,
} from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";

const TREE = { PI_SUBAGENT_TREE_DIR: "/a/tree" };

function sibling(id: string, name: string, agent: string, messageFrom?: string) {
	return {
		id,
		name,
		agent,
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: 0,
		sessionFile: `/s/${id}.jsonl`,
		launchMetadata: messageFrom === undefined ? undefined : { version: 1, mode: "background", messageFrom },
	} satisfies RunningSubagent;
}

function rules(messageTo: string) {
	return { messageTo: parseMessageRule(messageTo) } satisfies AgentDefaults;
}

afterEach(() => runningSubagents.clear());

void describe("the sibling roster line of a child's task (ticket 12)", () => {
	void it("lists the running siblings both sides' rules allow, with name, agent and member id", () => {
		runningSubagents.set("a1", sibling("a1", "scout", "scout", "siblings"));
		runningSubagents.set("b2", sibling("b2", "fixer", "worker"));
		runningSubagents.set("c3", sibling("c3", "checker", "reviewer", "siblings:scout"));

		assert.equal(
			siblingRosterLine(rules("parent, siblings"), "worker", TREE, new Set()),
			`\n\nRunning siblings you may message with subagent_message: scout (scout, id ${memberIdForInbox("/s/a1.jsonl.inbox")}).`,
		);
	});

	void it("has no line under default rules, without a tree, under message-to: none, or with the tool denied", () => {
		runningSubagents.set("a1", sibling("a1", "scout", "scout", "siblings"));

		assert.equal(siblingRosterLine(null, "worker", TREE, new Set()), "");
		assert.equal(siblingRosterLine(rules("siblings"), "worker", { PI_SUBAGENT_TREE_DIR: "" }, new Set()), "");
		assert.equal(siblingRosterLine(rules("none"), "worker", TREE, new Set()), "");
		assert.equal(siblingRosterLine(rules("siblings"), "worker", TREE, new Set(["subagent_message"])), "");
	});

	for (const [label, frontmatter] of [
		["session-mode: fork", "session-mode: fork"],
		["no-session: true", "no-session: true"],
	] as const) {
		void it(`is in the task of a background ${label} child`, async () => {
			const savedArtifactRoot = process.env.PI_SUBAGENT_CACHE_DIR;
			process.env.PI_SUBAGENT_CACHE_DIR = createTestDir();
			const cwd = createTestDir();
			bindTopLevelTree(extensionContext({ cwd, sessionManager: SessionManager.create(cwd, cwd) }), {});

			try {
				mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
				writeFileSync(
					join(cwd, ".pi", "agents", "worker.md"),
					`---\nname: worker\nmode: background\n${frontmatter}\nmessage-to: parent, siblings\n---\nWorker body.`,
				);
				const parentSession = join(cwd, "parent.jsonl");
				writeFileSync(
					parentSession,
					`${[SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
				);
				runningSubagents.set("a1", sibling("a1", "scout", "scout", "siblings"));

				const plan = await buildBackgroundLaunchPlan(
					{ name: "forked-worker", title: "Forked worker", task: "Do the work", agent: "worker" },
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

				assert.equal(plan.launch.directTask, true);
				assert.match(
					plan.fullTask,
					new RegExp(
						`Do the work\n\nRunning siblings you may message with subagent_message: scout \\(scout, id ${memberIdForInbox("/s/a1.jsonl.inbox")}\\)\\.`,
					),
				);
			} finally {
				leaveTopLevelTree("quit");

				if (savedArtifactRoot === undefined) delete process.env.PI_SUBAGENT_CACHE_DIR;
				else process.env.PI_SUBAGENT_CACHE_DIR = savedArtifactRoot;
			}
		});
	}
});
