import type { TextContent } from "@earendil-works/pi-ai";
import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { formatResumedSubagentText } from "../../src/runtime/running-registry.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/tools/subagent-tools.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../../src/types.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import {
	afterEach,
	assert,
	describe,
	ExtensionRecorder,
	getLaunchedSubagentResultForTest,
	it,
	type RecordedTool,
	resetSubagentStateForTest,
	setRunningSubagentForTest,
	toolContext,
} from "../support/index.ts";
import { sampleRecord } from "../support/worktree-records.ts";

isolateAmbientSpawnGrant();

/** The parent-facing texts this suite pins (README "Child worktrees"). */
const FALLBACK_WARNING =
	'Warning: sub-agent "notes-writer" works directly in /work/notes, not in a child worktree: it is not inside a Git repository. Its edits land there, and its result has no handoff to integrate.';

const BRANCH = "pi-subagents/writer/0123456789ab";

const WORKTREE_SENTENCE = `It edits its own worktree on branch ${BRANCH}; your files change only when you integrate the handoff in its result.`;

/** What a launch adds to the running child: a fallback, a worktree, or a launch failure. */
type Placement = Pick<RunningSubagent, "worktreeFallback" | "worktree"> | Error;

function worktreeOf(branch: string): NonNullable<RunningSubagent["worktree"]> {
	return {
		claim: {
			folder: "/records",
			owner: { pid: 1, pgid: 1, sessionId: "s", nonce: "n" },
			release: () => Promise.resolve(),
		},
		record: sampleRecord({ branch }),
		recordsFolder: "/records",
		commonDir: "/common",
	};
}

async function watch(running: RunningSubagent): Promise<SubagentResult> {
	return {
		name: running.name,
		task: running.task,
		summary: "the report",
		summarySource: "subagent",
		sessionFile: running.sessionFile,
		exitCode: 0,
		elapsed: 1,
	};
}

function makeRuntime(defs: AgentDefaults, placements: Readonly<Record<string, Placement>>): SubagentToolRuntime {
	const launch = async (params: SubagentParamsInput, mode: "background" | "interactive"): Promise<RunningSubagent> => {
		const placement = placements[params.name];

		if (placement instanceof Error) throw placement;

		const running: RunningSubagent = {
			id: `${params.name}-id`,
			name: params.name,
			task: params.task,
			title: params.title,
			agent: params.agent,
			mode,
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: params.blocking,
			async: params.async,
			startTime: Date.now(),
			sessionFile: `/tmp/${params.name}.jsonl`,
			...placement,
		};

		setRunningSubagentForTest(running);

		return running;
	};

	return {
		loadAgentDefaults: () => defs,
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: (params) => launch(params, "background"),
		launchSubagent: (params) => launch(params, "interactive"),
		watchBackgroundSubagent: watch,
		watchSubagent: watch,
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: (running, signal) => getLaunchedSubagentResultForTest(running, signal),
		stopRunningSubagent: async () => {},
		muxUnavailableResult: () => ({ content: [{ type: "text", text: "mux unavailable" }], details: {} }),
	};
}

function registerTool(runtime: SubagentToolRuntime): RecordedTool {
	const recorder = new ExtensionRecorder();
	registerSubagentCoreTools(recorder, () => true, runtime);
	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return tool;
}

type ChildInput = Pick<SubagentParamsInput, "agent" | "name" | "title" | "task">;

function child(name: string): ChildInput {
	return { agent: "writer", name, title: `Title of ${name}`, task: "Write the notes" };
}

async function launchText(
	defs: AgentDefaults,
	placements: Readonly<Record<string, Placement>>,
	input: ChildInput | { children: ChildInput[] },
) {
	const result = await registerTool(makeRuntime(defs, placements)).execute(
		"call",
		input,
		undefined,
		undefined,
		toolContext({ hasUI: true, cwd: "/work" }),
	);

	return result.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

const ASYNC_AGENT: AgentDefaults = { spawning: false, mode: "background", async: true };

const FALLBACK: Placement = {
	worktreeFallback: { folder: "/work/notes", reason: "it is not inside a Git repository" },
};

void describe("worktree notes in subagent launch results", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("starts an async launch result with the fallback warning", async () => {
		const text = await launchText(ASYNC_AGENT, { "notes-writer": FALLBACK }, child("notes-writer"));

		assert.ok(text.startsWith(`${FALLBACK_WARNING}\n\n`), text);
		assert.match(text, /launched async with id notes-writer-id/);
	});

	void it("starts a blocking launch result with the fallback warning", async () => {
		const text = await launchText(
			{ ...ASYNC_AGENT, async: false },
			{ "notes-writer": FALLBACK },
			child("notes-writer"),
		);

		assert.ok(text.startsWith(`${FALLBACK_WARNING}\n\n`), text);
		assert.match(text, /the report/);
	});

	void it("warns only for the batch child that fell back and names the branch of the worktree child", async () => {
		const placements = { "notes-writer": FALLBACK, "code-writer": { worktree: worktreeOf(BRANCH) } };

		const text = await launchText(ASYNC_AGENT, placements, {
			children: [child("notes-writer"), child("code-writer")],
		});

		assert.equal(text.split(FALLBACK_WARNING).length, 2, `one warning:\n${text}`);
		assert.doesNotMatch(text, /sub-agent "code-writer" works directly/);
		assert.ok(
			text.includes(`Sub-agent "code-writer" launched async with id code-writer-id. ${WORKTREE_SENTENCE} `),
			text,
		);
	});

	void it("names the fallback of a started child when a later batch launch fails", async () => {
		const placements = { "notes-writer": FALLBACK, "code-writer": new Error("the pane did not open") };

		await assert.rejects(
			registerTool(makeRuntime(ASYNC_AGENT, placements)).execute(
				"call",
				{ children: [child("notes-writer"), child("code-writer")] },
				undefined,
				undefined,
				toolContext({ hasUI: true, cwd: "/work" }),
			),
			(error: Error) => error.message.includes("the pane did not open") && error.message.includes(FALLBACK_WARNING),
		);
	});

	void it("keeps the async launch text of a child without a worktree or a fallback", async () => {
		const text = await launchText(ASYNC_AGENT, {}, child("plain-writer"));

		assert.equal(
			text,
			'Sub-agent "plain-writer" launched async with id plain-writer-id. Results will be delivered automatically as a steer message when it finishes. Use this exact id if you need to resume or stop this child.',
		);
	});

	void it("names the branch when an async resume restarts a worktree child", () => {
		const base = { name: "code-writer" } as const;

		assert.equal(
			formatResumedSubagentText({ ...base, worktree: worktreeOf(BRANCH) }),
			`Session "code-writer" resumed. ${WORKTREE_SENTENCE}`,
		);
		assert.equal(formatResumedSubagentText(base), 'Session "code-writer" resumed.');
	});
});
