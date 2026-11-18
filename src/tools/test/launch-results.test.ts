import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { extensionContext, toolContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import {
	getAgentListEntriesForTest,
	getAgentListSignatureForTest,
	getCompletedSubagentResultForTest,
	getLaunchedSubagentResultForTest,
	getSubagentBatchStopMetadataForTest,
	markSubagentBatchBlockingForTest,
	renderAgentListReminderForTest,
	requestSubagentBatchStopForTest,
	resetSubagentStateForTest,
	routeDetachedSubagentCompletionForTest,
	setRunningSubagentForTest,
	subagentsExtension,
	waitForSubagentForTest,
} from "../../../test/support/project.ts";
import { isolateAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";
import { rosterField } from "../../../test/support/roster-field.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../subagent-tools.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { recordingParent } from "../../../test/runtime/parent-messages.ts";
import { detailsOf, textOf } from "../../../test/runtime/report-details.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";

isolateAmbientSpawnGrant();

const ROSTER_DETAILS_SCHEMA = Type.Object({
	entries: Type.Array(Type.Object({ name: Type.String() })),
	signature: Type.String(),
	supersedes: Type.Optional(Type.Boolean()),
});

/** The roster message the startup catalog handler attaches, with its details schema-checked. */
function rosterMessageOf(results: Array<BeforeAgentStartEventResult | undefined>) {
	const message = results.find((result) => result?.message !== undefined)?.message;

	assert.ok(message, "the startup catalog message is attached exactly once after session start");

	const details: unknown = message.details;

	if (!Value.Check(ROSTER_DETAILS_SCHEMA, details)) throw new Error("The roster message has malformed details.");

	return { ...message, details };
}

/** The roster guidance text, flattened defensively if a handler ever attaches content blocks. */
function rosterContentOf(message: { content: string | Array<{ type: string; text?: string }> }): string {
	return Array.isArray(message.content)
		? message.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("")
		: message.content;
}

/** A typed `before_agent_start` event; the roster handler reads only the type. */
function beforeAgentStartEvent(prompt: string): BeforeAgentStartEvent {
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
	};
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
		// Pi parks `nextTurn` until the next human prompt and ignores triggerTurn.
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
		// The tool_call hook classifies a launch from frontmatter (`async: true`)
		// and requests the coordinator-only turn stop before execute runs. When
		// the launch is then awaited anyway, the completed report is already in
		// this tool result; a stop mark here would end the turn unread.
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
		// Replays the failing nested run: a `pi -p` parent (no UI) launches an
		// `async: true` agent. The tool_call hook already requested the batch
		// stop; the launch itself must be awaited and must not end the turn.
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

	void it("injects one hidden startup catalog for top-level actionable sessions", async () => {
		// A print-mode session without the durable turn awaits every launch (ticket 15 keeps that behind the toggle).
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

		const message = rosterMessageOf(await recorder.emitAndCollect(beforeAgentStartEvent("hi"), ctx));
		const entries = getAgentListEntriesForTest(dir);
		const content = rosterContentOf(message);

		assert.equal(message.customType, "subagent_roster");
		assert.equal(message.display, false);
		assert.equal(message.details.entries[0]?.name, "reviewer");
		assert.equal(message.details.signature, getAgentListSignatureForTest(entries));
		assert.match(content, /^<system-reminder>\nYou can launch these agents as subagents/);
		// Every launch is awaited, so the roster says so instead of promising a
		// later report the model would plan around.
		assert.match(content, /`reviewer`: Review changes for regressions[\s\S]*?tool_return: wait_here/m);
		assert.match(content, /\n<\/subagent-roster>\n<subagent-rules>\n/);
		assert.match(
			content,
			/tool_return=wait_here: the call waits until the subagent finishes\. In this session every launch waits, so read the report in the tool result and continue/,
		);
		assert.doesNotMatch(content, /later_message/);
		assert.match(
			content,
			/context=fresh_chat_needs_full_brief: write a self-contained task with objective, scope, files, constraints, and expected output/,
		);
		assert.match(content, /context=copy_of_this_chat: the subagent starts from this conversation/);
		// A model read "finishes and closes itself" as "cannot talk while it runs" and resumed a chess child per move.
		assert.match(
			content,
			/completion=exits_automatically: the subagent closes itself when its task is done\. completion=/,
		);
		// Every launch waits here, and a parent that waits for a child declines its question: no back-and-forth advice,
		// also when the session can message.
		assert.doesNotMatch(content, /back-and-forth/);
		assert.doesNotMatch(
			renderAgentListReminderForTest(entries, { messaging: true, awaitAllLaunches: true }),
			/back-and-forth/,
		);
		assert.match(
			renderAgentListReminderForTest(entries, { messaging: true }),
			/\n- For a back-and-forth with a runs_as=hidden_process subagent while it runs, brief it to ask each step with subagent_message kind question and wait with subagent_wait_answer; answer with reply_to\. A resume per turn restarts it\.\n/,
		);
		assert.doesNotMatch(
			renderAgentListReminderForTest(entries, { messaging: false }),
			/back-and-forth/,
			"a session without subagent_message cannot answer a question",
		);
		assert.match(content, /\n<\/subagent-rules>\n<\/system-reminder>$/);
		assert.equal(renderAgentListReminderForTest(entries, { awaitAllLaunches: true }), content);
		assert.match(
			renderAgentListReminderForTest(entries),
			/tool_return: later_message[\s\S]*tool_return=later_message: the call returns before the work is done/,
		);
		assert.deepEqual(
			(await recorder.emitAndCollect(beforeAgentStartEvent("again"), ctx)).filter((result) => result?.message),
			[],
		);
	});

	// Ticket 15: the durable turn keeps a print-mode parent's run open for later reports, so its roster labels each
	// agent by its own launch timing.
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

		const content = rosterContentOf(rosterMessageOf(await recorder.emitAndCollect(beforeAgentStartEvent("hi"), ctx)));

		assert.equal(rosterField(content, "reviewer", "tool_return"), "later_message");
		assert.equal(rosterField(content, "checker", "tool_return"), "wait_here");
		// An `llm-as-a-verifier` launch still waits in the tool call under the durable turn (`subagent-batch-launch.ts`).
		assert.equal(rosterField(content, "verifier", "tool_return"), "wait_here");
		assert.match(content, /tool_return=later_message: the call returns before the work is done/);
		assert.doesNotMatch(content, /In this session every launch waits/);
	});

	void it("queues reload catalog changes for the next turn instead of interrupting immediately", async () => {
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

		const startup = rosterMessageOf(await recorder.emitAndCollect(beforeAgentStartEvent("start"), ctx));
		assert.equal(startup.details.supersedes, undefined);

		writeFileSync(
			join(agentsDir, "researcher.md"),
			`---\nname: researcher\ndescription: Investigate open-ended questions\nmode: background\n---\n\nResearcher body.`,
		);

		const reload: SessionStartEvent = { type: "session_start", reason: "reload" };
		recorder.emit(reload, ctx);

		const reloaded = rosterMessageOf(await recorder.emitAndCollect(beforeAgentStartEvent("continue"), ctx));
		assert.equal(reloaded.details.supersedes, true);
		assert.match(rosterContentOf(reloaded), /`researcher`: Investigate open-ended questions/);
		assert.equal(rosterField(rosterContentOf(reloaded), "researcher", "tool_return"), "wait_here");
		assert.equal(rosterField(rosterContentOf(reloaded), "researcher", "runs_as"), "hidden_process");
		assert.equal(rosterField(rosterContentOf(reloaded), "researcher", "context"), "fresh_chat_needs_full_brief");
		assert.equal(rosterField(rosterContentOf(reloaded), "researcher", "completion"), "exits_automatically");

		recorder.emit(reload, ctx);
		assert.deepEqual(
			(await recorder.emitAndCollect(beforeAgentStartEvent("continue again"), ctx)).filter((result) => result?.message),
			[],
		);
	});
});
