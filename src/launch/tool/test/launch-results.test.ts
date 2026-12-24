import type { BeforeAgentStartEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	writeFileSync,
} from "../../../../test/support/index.ts";
import { extensionContext, toolContext } from "../../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import {
	getAgentListEntriesForTest,
	getCompletedSubagentResultForTest,
	getLaunchedSubagentResultForTest,
	getSubagentBatchStopMetadataForTest,
	markSubagentBatchBlockingForTest,
	renderAgentListSectionForTest,
	requestSubagentBatchStopForTest,
	resetSubagentStateForTest,
	routeDetachedSubagentCompletionForTest,
	setRunningSubagentForTest,
	subagentsExtension,
	waitForSubagentForTest,
} from "../../../../test/support/project.ts";
import { isolateAmbientSpawnGrant } from "../../../../test/support/ambient-spawn-grant.ts";
import { rosterBehavior } from "../../../../test/support/roster-field.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../subagent-tools.ts";
import type { RunningSubagent, SubagentResult } from "../../../types.ts";
import { recordingParent } from "../../../../test/support/parent-messages.ts";
import { detailsOf, textOf } from "../../../../test/support/report-details.ts";

isolateAmbientSpawnGrant();

async function rosterSectionOf(recorder: ExtensionRecorder, ctx: ExtensionContext, prompt: string) {
	const event: BeforeAgentStartEvent = beforeAgentStartEvent(prompt);
	const results = await recorder.emitAndCollect(event, ctx);
	assert.ok(
		results.every((result) => result === undefined),
		"the list is a prompt section, not a message or a prompt",
	);
	const section = event.systemPromptOptions.sections.subagents;
	assert.ok(section, "the run sets the subagents section");

	return section;
}

function beforeAgentStartEvent(prompt: string) {
	return {
		type: "before_agent_start",
		messageType: "user",
		prompt,
		systemPrompt: "sys",
		systemPromptOptions: {
			cwd: process.cwd(),
			selectedTools: [],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			promptGuidelines: [],
			sections: {},
			contextFiles: [],
			skills: [],
			appendSystemPrompt: "",
		},
	} satisfies BeforeAgentStartEvent;
}

void describe("subagent launch result delivery", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("marks async detached launch results as terminating the current tool batch", async () => {
		const running: RunningSubagent = {
			id: "child-terminate",
			name: "Child",
			task: "Do work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-terminate.jsonl",
		};

		const result = await getLaunchedSubagentResultForTest(running);
		assert.equal(detailsOf(result).status, "started");
		assert.equal(result.terminate, true);
	});

	void it("does not terminate async launch results when coordinator-only turn stop is disabled", async () => {
		process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";

		const running: RunningSubagent = {
			id: "child-no-terminate-opt-out",
			name: "Child",
			task: "Do work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-no-terminate-opt-out.jsonl",
		};

		const result = await getLaunchedSubagentResultForTest(running);
		assert.equal(detailsOf(result).status, "started");
		assert.equal(detailsOf(result).async, true);
		assert.equal(result.terminate, undefined);
	});

	void it("does not defer same-turn detached async completion when coordinator-only turn stop is disabled", async () => {
		process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";
		const { pi, sent } = recordingParent();

		const running: RunningSubagent = {
			id: "child-no-defer-opt-out",
			name: "Async child",
			task: "Start work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-no-defer-opt-out.jsonl",
		};

		setRunningSubagentForTest(running);
		const asyncResult = await getLaunchedSubagentResultForTest(running);
		routeDetachedSubagentCompletionForTest(pi, running, {
			name: running.name,
			task: running.task,
			summary: "Async done",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 1,
		});

		assert.equal(asyncResult.terminate, undefined);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].options?.deliverAs, "steer");
	});

	void it("steers a same-turn detached async completion so the parent reads it without a human prompt", async () => {
		const { pi, sent } = recordingParent();

		const running: RunningSubagent = {
			id: "child-deferred-steer",
			name: "Async child",
			task: "Start work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-deferred-steer.jsonl",
		};

		setRunningSubagentForTest(running);
		const asyncResult = await getLaunchedSubagentResultForTest(running);
		routeDetachedSubagentCompletionForTest(pi, running, {
			name: running.name,
			task: running.task,
			summary: "Async done",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 1,
		});

		assert.equal(asyncResult.terminate, true);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].options?.deliverAs, "steer");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "steer");
	});

	void it("steers a same-turn detached async completion in an auto-exit session so it is read before exit", async () => {
		process.env.PI_SUBAGENT_AUTO_EXIT = "1";
		const { pi, sent } = recordingParent();

		const running: RunningSubagent = {
			id: "child-auto-exit-steer",
			name: "Async child",
			task: "Start work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-auto-exit-steer.jsonl",
		};

		setRunningSubagentForTest(running);
		const asyncResult = await getLaunchedSubagentResultForTest(running);
		routeDetachedSubagentCompletionForTest(pi, running, {
			name: running.name,
			task: running.task,
			summary: "Async done",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 1,
		});

		assert.equal(asyncResult.terminate, true);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].options?.deliverAs, "steer");
		assert.equal(sent[0].options.triggerTurn, true);
	});

	void it("awaits async children when the current subagent batch has a sync child", async () => {
		markSubagentBatchBlockingForTest();

		const asyncRunning: RunningSubagent = {
			id: "child-mixed-async-awaited",
			name: "Async child",
			task: "Start work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mixed-async-awaited.jsonl",
			completionPromise: Promise.resolve({
				name: "Async child",
				task: "Start work",
				summary: "Async done",
				sessionFile: "/tmp/child-mixed-async-awaited.jsonl",
				exitCode: 0,
				elapsed: 1,
			}),
		};

		setRunningSubagentForTest(asyncRunning);
		const asyncResult = await getLaunchedSubagentResultForTest(asyncRunning);
		assert.equal(detailsOf(asyncResult).status, "completed");
		assert.equal(detailsOf(asyncResult).deliveryState, "awaited");
		assert.equal(detailsOf(asyncResult).async, true);
		assert.equal(asyncResult.terminate, undefined);
		assert.equal(getCompletedSubagentResultForTest(asyncRunning.id)?.deliveredTo, "wait");
	});

	void it("does not mark mixed async and sync launch results as terminating when coordinator-only turn stop is disabled", async () => {
		process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";

		const asyncRunning: RunningSubagent = {
			id: "child-mixed-async-opt-out",
			name: "Async child",
			task: "Start work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mixed-async-opt-out.jsonl",
		};

		const syncRunning: RunningSubagent = {
			id: "child-mixed-sync-opt-out",
			name: "Sync child",
			task: "Gate work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: true,
			async: false,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mixed-sync-opt-out.jsonl",
			completionPromise: Promise.resolve({
				name: "Sync child",
				task: "Gate work",
				summary: "Done",
				sessionFile: "/tmp/child-mixed-sync-opt-out.jsonl",
				exitCode: 0,
				elapsed: 1,
			}),
		};

		setRunningSubagentForTest(asyncRunning);
		setRunningSubagentForTest(syncRunning);
		const asyncResult = await getLaunchedSubagentResultForTest(asyncRunning);
		const syncResult = await getLaunchedSubagentResultForTest(syncRunning);
		assert.equal(asyncResult.terminate, undefined);
		assert.equal(detailsOf(syncResult).status, "completed");
		assert.equal(syncResult.terminate, undefined);
	});

	void it("does not mark sync launch results as terminating the current tool batch", async () => {
		const running: RunningSubagent = {
			id: "child-sync-no-terminate",
			name: "Child",
			task: "Do work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: true,
			async: false,
			startTime: Date.now(),
			sessionFile: "/tmp/child-sync-no-terminate.jsonl",
			completionPromise: Promise.resolve({
				name: "Child",
				task: "Do work",
				summary: "Done",
				sessionFile: "/tmp/child-sync-no-terminate.jsonl",
				exitCode: 0,
				elapsed: 1,
			}),
		};

		setRunningSubagentForTest(running);
		const result = await getLaunchedSubagentResultForTest(running);
		assert.equal(detailsOf(result).status, "completed");
		assert.equal(result.terminate, undefined);
	});

	void it("never terminates an awaited result even when the batch stop was requested from frontmatter", async () => {
		requestSubagentBatchStopForTest();

		const running: RunningSubagent = {
			id: "child-awaited-after-stop",
			name: "Child",
			task: "Do work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: true,
			async: false,
			startTime: Date.now(),
			sessionFile: "/tmp/child-awaited-after-stop.jsonl",
			completionPromise: Promise.resolve({
				name: "Child",
				task: "Do work",
				summary: "## Findings",
				sessionFile: "/tmp/child-awaited-after-stop.jsonl",
				exitCode: 0,
				elapsed: 687,
			}),
		};

		setRunningSubagentForTest(running);
		const result = await getLaunchedSubagentResultForTest(running);
		assert.equal(detailsOf(result).status, "completed");
		assert.equal(detailsOf(result).deliveryState, "awaited");
		assert.equal(result.terminate, undefined);
	});

	void it("records a headless forced-sync launch as a blocking batch so the completed report is read", async () => {
		requestSubagentBatchStopForTest();
		const launchedParams: Array<{ async?: boolean; blocking?: boolean }> = [];

		const runtime: SubagentToolRuntime = {
			loadAgentDefaults: () => ({ spawning: false, async: true, mode: "background" }),
			resolveEffectiveSessionMode: () => "lineage-only",
			resolveTaskSessionMode: () => "lineage-only",
			launchBackgroundSubagent: async (params) => {
				launchedParams.push({ async: params.async, blocking: params.blocking });

				const running: RunningSubagent = {
					id: "scout-1",
					name: params.name,
					task: params.task,
					title: params.title,
					agent: params.agent,
					mode: "background",
					executionState: "running",
					deliveryState: "detached",
					parentClosePolicy: "terminate",
					blocking: params.blocking,
					async: params.async,
					startTime: Date.now(),
					sessionFile: "/tmp/scout-1.jsonl",
				};

				setRunningSubagentForTest(running);

				return running;
			},
			launchSubagent: async () => {
				throw new Error("headless parents never open a pane");
			},
			watchBackgroundSubagent: async () =>
				({
					name: "scout-1",
					task: "Recon",
					summary: "## Findings",
					summarySource: "subagent",
					sessionFile: "/tmp/scout-1.jsonl",
					exitCode: 0,
					elapsed: 687,
				}) satisfies SubagentResult,
			watchSubagent: async () => new Promise<SubagentResult>(() => {}),
			getWatcherSignal: (_running, controller) => controller.signal,
			wireSubagentSteerBack: () => {},
			startWidgetRefresh: () => {},
			getLaunchedSubagentResult: (running, signal) => getLaunchedSubagentResultForTest(running, signal),
			stopRunningSubagent: async () => {},
		};

		const recorder = new ExtensionRecorder();
		registerSubagentCoreTools(recorder, () => true, runtime);
		const tool = recorder.tools.get("subagent");

		if (!tool) throw new Error("subagent tool was not registered");

		const result = await tool.execute(
			"call-1",
			{ agent: "scout", name: "scout-1", title: "Recon", task: "Recon" },
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		assert.deepEqual(launchedParams, [{ async: false, blocking: true }]);
		assert.deepEqual(getSubagentBatchStopMetadataForTest(), {});
		assert.equal(detailsOf(result).status, "completed");
		assert.equal(detailsOf(result).deliveryState, "awaited");
		assert.match(textOf(result), /## Findings/);
		assert.equal(result.terminate, undefined);
	});

	void it("keeps parent tools available after waiting for detached children", async () => {
		const running: RunningSubagent = {
			id: "child-guard",
			name: "Child",
			task: "Do work",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: Date.now(),
			sessionFile: "/tmp/child-guard.jsonl",
			completionPromise: Promise.resolve({
				name: "Child",
				task: "Do work",
				summary: "Done",
				sessionFile: "/tmp/child-guard.jsonl",
				exitCode: 0,
				elapsed: 1,
			}),
		};

		setRunningSubagentForTest(running);
		const waited = await waitForSubagentForTest({ id: "Child" });
		assert.equal(detailsOf(waited).status, "completed");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "wait");
	});

	void it("sets the agent list section on every run of a top-level actionable session", async () => {
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes for regressions\nmode: background\n---\n\nReviewer body.`,
		);

		const recorder = new ExtensionRecorder();
		subagentsExtension(recorder);

		const ctx = extensionContext({ cwd: dir, mode: "print", hasUI: false });

		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		const content = await rosterSectionOf(recorder, ctx, "hi");
		const entries = getAgentListEntriesForTest(dir);

		assert.match(content, /^You can launch these agents as subagents/);
		assert.match(
			content,
			/`reviewer`: Review changes for regressions\n {2}behavior: wait_here, hidden_process, fresh_chat_needs_full_brief, exits_automatically\n/,
		);
		assert.match(content, /\n\n<rules>\n/);
		assert.match(
			content,
			/\n- wait_here: the call waits until the subagent finishes\. In this session every launch waits, so read the report in the tool result and continue/,
		);
		assert.doesNotMatch(content, /later_message/);
		assert.match(
			content,
			/\n- fresh_chat_needs_full_brief: write a self-contained task with objective, scope, files, constraints, and expected output\.\n/,
		);
		assert.doesNotMatch(content, /copy_of_this_chat/, "no listed agent copies this chat");
		assert.match(content, /\n- exits_automatically: the subagent closes itself when its task is done\.\n/);
		assert.doesNotMatch(content, /human_or_agent_must_finish/, "no listed agent stays open");
		assert.doesNotMatch(content, /back-and-forth/);
		assert.doesNotMatch(
			renderAgentListSectionForTest(entries, { messaging: true, awaitAllLaunches: true }),
			/back-and-forth/,
		);
		assert.match(
			renderAgentListSectionForTest(entries, { messaging: true }),
			/\n- For a back-and-forth with a hidden_process subagent while it runs, brief it to ask each step with subagent_message kind question and wait with subagent_wait_answer; answer with reply_to\. A resume per turn restarts it\.\n/,
		);
		assert.doesNotMatch(
			renderAgentListSectionForTest(entries, { messaging: false }),
			/back-and-forth/,
			"a session without subagent_message cannot answer a question",
		);
		assert.match(content, /\n<\/rules>$/);
		assert.equal(renderAgentListSectionForTest(entries, { awaitAllLaunches: true }), content);
		assert.match(
			renderAgentListSectionForTest(entries),
			/\n {2}behavior: later_message, [\s\S]*\n- later_message: the call returns before the work is done/,
		);
		assert.equal(await rosterSectionOf(recorder, ctx, "again"), content);
	});

	void it("labels each agent by its own timing for a print-mode session with the durable turn", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes for regressions\nmode: background\n---\n\nReviewer body.`,
		);
		writeFileSync(
			join(agentsDir, "checker.md"),
			`---\nname: checker\ndescription: Check one claim\nmode: background\nasync: false\n---\n\nChecker body.`,
		);
		writeFileSync(
			join(agentsDir, "verifier.md"),
			`---\nname: verifier\ndescription: Verify one fix\nmode: background\nllm-as-a-verifier: true\n---\n\nVerifier body.`,
		);

		const recorder = new ExtensionRecorder();
		subagentsExtension(recorder);
		const ctx = extensionContext({ cwd: dir, mode: "print", hasUI: false });
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		const content = await rosterSectionOf(recorder, ctx, "hi");

		assert.equal(rosterBehavior(content, "reviewer", "tool_return"), "later_message");
		assert.equal(rosterBehavior(content, "checker", "tool_return"), "wait_here");
		assert.equal(rosterBehavior(content, "verifier", "tool_return"), "wait_here");
		assert.match(content, /\n- later_message: the call returns before the work is done/);
		assert.match(content, /\n- wait_here: the call waits until the subagent finishes\.\n/);
		assert.doesNotMatch(content, /In this session every launch waits/);
	});

	void it("shows a catalog change in the next run's section", async () => {
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes for regressions\n---\n\nReviewer body.`,
		);

		const recorder = new ExtensionRecorder();
		subagentsExtension(recorder);

		const ctx = extensionContext({ cwd: dir, mode: "print", hasUI: false });

		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		assert.doesNotMatch(await rosterSectionOf(recorder, ctx, "start"), /researcher/);

		writeFileSync(
			join(agentsDir, "researcher.md"),
			`---\nname: researcher\ndescription: Investigate open-ended questions\nmode: background\n---\n\nResearcher body.`,
		);

		const changed = await rosterSectionOf(recorder, ctx, "continue");
		assert.match(changed, /`researcher`: Investigate open-ended questions/);
		assert.equal(rosterBehavior(changed, "researcher", "tool_return"), "wait_here");
		assert.equal(rosterBehavior(changed, "researcher", "runs_as"), "hidden_process");
		assert.equal(rosterBehavior(changed, "researcher", "context"), "fresh_chat_needs_full_brief");
		assert.equal(rosterBehavior(changed, "researcher", "completion"), "exits_automatically");
	});
});
