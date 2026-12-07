import { contentText } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import * as fc from "fast-check";
import { rmSync } from "node:fs";
import { seedSubagentSessionFile } from "../session-files.ts";
import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	SESSION_HEADER,
	writeFileSync,
} from "../../../test/support/index.ts";

const TIMESTAMP = new Date(0).toISOString();

type AgentMessage = ReturnType<SessionManager["buildSessionProjection"]>["messages"][number];

const sectionName = fc.constantFrom("subagents", "skills", "worktree");

const systemPlan = fc.record({
	content: fc.constantFrom("", "Appended prompt text."),
	sections: fc.dictionary(sectionName, fc.option(fc.constantFrom("first text", "second text"), { nil: null })),
	addsTool: fc.boolean(),
});

const entryPlan = fc.oneof(
	fc.constant({ kind: "user" as const }),
	fc.constant({ kind: "roster" as const }),
	fc
		.constantFrom("pi-subagents:swarm-instructions", "pi-subagents:swarm-stop")
		.map((customType) => ({ kind: "swarm" as const, customType })),
	systemPlan.map((system) => ({ kind: "system" as const, system })),
);

type EntryPlan = typeof entryPlan extends fc.Arbitrary<infer T> ? T : never;

const parentBranchPlan = fc.record({
	beforeCompaction: fc.array(entryPlan, { minLength: 1, maxLength: 8 }),
	firstKept: fc.nat(),
	checkpointSections: fc.dictionary(sectionName, fc.constantFrom("first text", "second text")),
	afterCompaction: fc.array(entryPlan, { maxLength: 4 }),
});

function entry(plan: EntryPlan, id: string, parentId: string | null) {
	const base = { id, parentId, timestamp: TIMESTAMP };

	if (plan.kind === "roster") {
		return { ...base, type: "custom_message", customType: "subagent_roster", content: "roster", display: false };
	}

	if (plan.kind === "swarm") {
		return {
			...base,
			type: "custom_message",
			customType: plan.customType,
			content: "You lead a swarm.",
			display: false,
		};
	}

	if (plan.kind === "system") {
		const { content, sections, addsTool } = plan.system;
		const tools = addsTool ? { toolsAdded: [{ name: `tool-${id}`, description: "A tool.", parameters: {} }] } : {};

		return { ...base, type: "message", message: { role: "system", content, sections, ...tools, timestamp: 0 } };
	}

	return {
		...base,
		type: "message",
		message: { role: "user", content: [{ type: "text", text: `question ${id}` }], timestamp: 0 },
	};
}

function buildParentBranch(plan: {
	beforeCompaction: EntryPlan[];
	firstKept: number;
	checkpointSections: Record<string, string>;
	afterCompaction: EntryPlan[];
}) {
	const entries: object[] = [];
	let parentId: string | null = null;

	plan.beforeCompaction.forEach((planned, index) => {
		const id = `before-${index}`;
		entries.push(entry(planned, id, parentId));
		parentId = id;
	});
	entries.push({
		type: "compaction",
		id: "compaction",
		parentId,
		timestamp: TIMESTAMP,
		summary: "Earlier work summarized.",
		firstKeptEntryId: `before-${plan.firstKept % plan.beforeCompaction.length}`,
		tokensBefore: 100,
		systemMessage: { role: "system", content: "Base prompt.", sections: plan.checkpointSections, timestamp: 0 },
	});
	parentId = "compaction";
	plan.afterCompaction.forEach((planned, index) => {
		const id = `after-${index}`;
		entries.push(entry(planned, id, parentId));
		parentId = id;
	});

	return { entries, leafId: parentId };
}

function withoutParentAgentList(messages: AgentMessage[]) {
	return messages.map((message) => {
		if (message.role === "user") return { role: "user", text: contentText(message.content) };

		if (message.role === "system") {
			const sections = Object.entries(message.sections ?? {}).filter(([name]) => name !== "subagents");

			return {
				role: "system",
				content: contentText(message.content),
				sections: Object.fromEntries(sections),
				toolsAdded: (message.toolsAdded ?? []).map((tool) => tool.name),
			};
		}

		return { role: message.role };
	});
}

function projection(sessionFile: string, dir: string) {
	return SessionManager.open(sessionFile, dir, dir).buildSessionProjection().messages;
}

function isParentOnlyMessage(message: AgentMessage) {
	return message.role === "custom";
}

void describe("dropping the parent's agent list and swarm lead messages from a fork child's copy", () => {
	void it("keeps everything the parent's model sees except the parent's agent list and swarm lead messages, whatever entry a compaction keeps from", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");

		fc.assert(
			fc.property(parentBranchPlan, (plan) => {
				const { entries, leafId } = buildParentBranch(plan);
				writeFileSync(
					parent,
					`${[{ ...SESSION_HEADER, cwd: dir, timestamp: TIMESTAMP }, ...entries].map((line) => JSON.stringify(line)).join("\n")}\n`,
				);
				rmSync(child, { force: true });

				seedSubagentSessionFile("fork", parent, child, dir, { activeLeafId: leafId });

				const parentSeen = projection(parent, dir).filter((message) => !isParentOnlyMessage(message));
				const childSeen = projection(child, dir);

				assert.deepEqual(withoutParentAgentList(childSeen), withoutParentAgentList(parentSeen));
				assert.ok(
					childSeen.every(
						(message) =>
							!isParentOnlyMessage(message) &&
							(message.role !== "system" || !("subagents" in (message.sections ?? {}))),
					),
					"the child's copy holds no agent list and no swarm lead message of the parent",
				);
			}),
		);
	});
});
