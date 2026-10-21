import {
	afterEach,
	assert,
	describe,
	ExtensionRecorder,
	it,
	resetSubagentStateForTest,
	toolContext,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

import {
	readSubagentCallInput,
	buildBatchChildDetails,
	hasRequiredLaunchFields,
} from "../../src/tools/subagent-call-input.ts";
import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/tools/subagent-tools.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../../src/types.ts";
import { initializeSpawnWidthForSession, releaseSlots, tryAcquireSlots } from "../../src/runtime/spawn-width.ts";

const deniedTools = new Set(["subagent", "set_tab_title"]);

function parameterDescriptions(): Record<string, { description?: string }> {
	const recorder = new ExtensionRecorder();

	registerSubagentCoreTools(recorder.api, (name) => name === "subagent", harnessRuntime().runtime);
	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	// The registered definition is the SubagentParams TypeBox object; serializing it
	// keeps the model/thinking/title description pins free of type assertions.
	const schema: { parameters?: { properties?: Record<string, { description?: string }> } } = JSON.parse(
		JSON.stringify(tool),
	);

	return schema.parameters?.properties ?? {};
}

function makeRunning(params: SubagentParamsInput): RunningSubagent {
	return {
		id: params.name,
		name: params.name,
		task: params.task,
		title: params.title,
		agent: params.agent,
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: `/tmp/${params.name}.jsonl`,
	};
}

/** Registers the real subagent tool against a recording runtime and returns the launched inputs with the tool. */
function harnessRuntime() {
	const launched: SubagentParamsInput[] = [];

	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({ spawning: true }),
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: async (params) => {
			launched.push(params);

			return makeRunning(params);
		},
		launchSubagent: async (params) => {
			launched.push(params);

			return makeRunning(params);
		},
		watchBackgroundSubagent: async () => new Promise<SubagentResult>(() => {}),
		watchSubagent: async () => new Promise<SubagentResult>(() => {}),
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
		stopRunningSubagent: async () => {},
		muxUnavailableResult: () => ({ content: [{ type: "text", text: "mux" }], details: {} }),
	};

	return { launched, runtime };
}

function registerSubagentTool() {
	const recorder = new ExtensionRecorder();
	const { launched, runtime } = harnessRuntime();

	registerSubagentCoreTools(recorder.api, (name) => name === "subagent", runtime);

	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return { launched, tool };
}

const executeContext = toolContext({ hasUI: false, cwd: process.cwd() });

const privilegedOverrides = { forcedCwd: "/tmp/elsewhere", launchEnv: { SECRET: "1" } };

const child = (name: string) => ({
	name,
	task: `Task for ${name}`,
	title: `Title for ${name}`,
	agent: "worker-a",
});

/** Launch one child of an agent with these defaults and return the tool result text and the launched inputs. */
async function launchWithAgentDefaults(agentDefaults: AgentDefaults) {
	const launched: SubagentParamsInput[] = [];
	const recorder = new ExtensionRecorder();
	const base = harnessRuntime();

	const runtime: SubagentToolRuntime = {
		...base.runtime,
		loadAgentDefaults: () => ({ spawning: true, ...agentDefaults }),
		launchBackgroundSubagent: async (params) => {
			launched.push(params);

			return makeRunning(params);
		},
		launchSubagent: async (params) => {
			launched.push(params);

			return makeRunning(params);
		},
	};

	registerSubagentCoreTools(recorder.api, (name) => name === "subagent", runtime);
	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");
	const result = await tool.execute("call-warn", child("warned-scout"), undefined, undefined, executeContext);

	return {
		launched,
		text: result.content.find((block) => block.type === "text")?.text ?? "",
	};
}

void describe("subagent tool input boundary", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("drops privileged launch overrides smuggled onto a single launch", async () => {
		const { launched, tool } = registerSubagentTool();
		await tool.execute(
			"call-1",
			{ ...child("solo-scout"), ...privilegedOverrides },
			undefined,
			undefined,
			executeContext,
		);

		assert.equal(launched.length, 1);
		assert.equal("forcedCwd" in launched[0], false);
		assert.equal("launchEnv" in launched[0], false);
		assert.equal(launched[0].name, "solo-scout");
	});

	void it("drops privileged launch overrides smuggled onto every batch child", async () => {
		const { launched, tool } = registerSubagentTool();

		await tool.execute(
			"call-2",
			{
				children: [
					{ ...child("batch-one"), ...privilegedOverrides },
					{ ...child("batch-two"), ...privilegedOverrides },
				],
			},
			undefined,
			undefined,
			executeContext,
		);

		assert.deepEqual(
			launched.map((params) => params.name),
			["batch-one", "batch-two"],
		);

		for (const params of launched) {
			assert.equal("forcedCwd" in params, false);
			assert.equal("launchEnv" in params, false);
		}
	});

	void it("prepends the agent's tool-typo warning to a single launch result", async () => {
		const launched: SubagentParamsInput[] = [];
		const recorder = new ExtensionRecorder();
		const base = harnessRuntime();

		const runtime: SubagentToolRuntime = {
			...base.runtime,
			loadAgentDefaults: () => ({ spawning: true, tools: "bashh" }),
			launchBackgroundSubagent: async (params) => {
				launched.push(params);

				return makeRunning(params);
			},
			launchSubagent: async (params) => {
				launched.push(params);

				return makeRunning(params);
			},
		};

		registerSubagentCoreTools(recorder.api, (name) => name === "subagent", runtime);
		const tool = recorder.tools.get("subagent");

		if (!tool) throw new Error("subagent tool was not registered");

		const result = await tool.execute("call-warn", child("warned-scout"), undefined, undefined, executeContext);

		const text = result.content.find((block) => block.type === "text");

		assert.match(text?.text ?? "", /Warning: tool "bashh" in tools: may be a typo of built-in "bash"/);
		assert.match(text?.text ?? "", /started/);
		assert.ok(
			(text?.text ?? "").indexOf("Warning") < (text?.text ?? "").indexOf("started"),
			"warning must precede the launch result text",
		);
		assert.equal(launched.length, 1, "a warning must not block the launch");
	});

	void it("AC9: warns about a hyphenated MCP server name and still launches", async () => {
		delete process.env.PI_SUBAGENT_PI_COMMAND;

		for (const tools of ["read,codemode,mcp__chrome-devtools__*", "read,codemode,mcp__bad-name__*,mcp__fake__*"]) {
			// oxlint-disable-next-line no-await-in-loop -- sequential launches keep the registered tools independent.
			const { launched, text } = await launchWithAgentDefaults({ tools });

			assert.match(text, /Warning: tools: entry "mcp__[a-z-]+__\*" matches no built-in MCP tool/, tools);
			assert.match(text, /started/);
			assert.equal(launched.length, 1, `${tools}: a warning must not block the launch`);
		}
	});

	void it("AC10: warns when mcp__ entries have no codemode or tool_search entry point", async () => {
		delete process.env.PI_SUBAGENT_PI_COMMAND;

		const noEntry = await launchWithAgentDefaults({ tools: "read,mcp__*" });

		assert.match(noEntry.text, /selects neither "codemode" nor "tool_search"/);

		// Default extensions load every built-in, so a pattern that matches an entry point is enough.
		for (const tools of ["read,code*,mcp__*", "read,tool_*,mcp__*", "read,grep,mcp"]) {
			// oxlint-disable-next-line no-await-in-loop -- sequential launches keep the registered tools independent.
			const { text } = await launchWithAgentDefaults({ tools });

			assert.doesNotMatch(text, /Warning/, tools);
		}
	});

	void it("warns for code* and tool_* under narrowed extensions, where a pattern loads no built-in", async () => {
		delete process.env.PI_SUBAGENT_PI_COMMAND;
		const noEntryPoint = /selects neither "codemode" nor "tool_search"/;

		for (const tools of ["read,code*,mcp__*", "read,tool_*,mcp__*"]) {
			// oxlint-disable-next-line no-await-in-loop -- sequential launches keep the registered tools independent.
			assert.match((await launchWithAgentDefaults({ tools, extensions: "none" })).text, noEntryPoint, tools);
		}

		assert.doesNotMatch(
			(await launchWithAgentDefaults({ tools: "read,code*,mcp__*", extensions: "builtin:codemode" })).text,
			noEntryPoint,
		);
	});

	void it("AC10: a deny-tools entry that removes the only entry point brings the warning back", async () => {
		delete process.env.PI_SUBAGENT_PI_COMMAND;

		const { text } = await launchWithAgentDefaults({ tools: "read,codemode,mcp__*", denyTools: "codemode" });

		assert.match(text, /selects neither "codemode" nor "tool_search"/);
	});

	void it("warns about a bare * entry point that narrowed extensions never load, and only then", async () => {
		delete process.env.PI_SUBAGENT_PI_COMMAND;
		const tools = "read,*,mcp__*";
		const noEntryPoint = /selects neither "codemode" nor "tool_search"/;

		// B1 implies no built-in for a bare *, so with extensions: none only builtin:mcp loads.
		assert.match((await launchWithAgentDefaults({ tools, extensions: "none" })).text, noEntryPoint);
		assert.match((await launchWithAgentDefaults({ tools, extensions: "builtin:mcp" })).text, noEntryPoint);
		assert.match(
			(await launchWithAgentDefaults({ tools, extensions: "builtin:codemode", denyTools: "codemode" })).text,
			noEntryPoint,
		);

		for (const extensions of [undefined, "all", "builtin:codemode", "builtin:tool-search"]) {
			// oxlint-disable-next-line no-await-in-loop -- sequential launches keep the registered tools independent.
			const { text } = await launchWithAgentDefaults({ tools, extensions });

			assert.doesNotMatch(text, noEntryPoint, String(extensions));
		}
	});

	void it("AC11: shows the typo warning and the MCP warnings together, typo first, in one message", async () => {
		delete process.env.PI_SUBAGENT_PI_COMMAND;

		const { text } = await launchWithAgentDefaults({ tools: "bashh,mcp__chrome-devtools__*" });
		const typo = text.indexOf('tool "bashh" in tools: may be a typo of built-in "bash"');
		const hyphen = text.indexOf("matches no built-in MCP tool");
		const entryPoint = text.indexOf('selects neither "codemode" nor "tool_search"');

		assert.ok(typo >= 0 && hyphen > typo && entryPoint > hyphen, `order typo<hyphen<entry point in: ${text}`);
		assert.ok(text.indexOf("started") > entryPoint, "all warnings precede the launch result text");
	});

	void it("AC13: shows only the typo warning when the child runs a wrapper Pi", async () => {
		process.env.PI_SUBAGENT_PI_COMMAND = "wrapper-pi";

		const { text } = await launchWithAgentDefaults({ tools: "bashh,mcp__*" });

		assert.match(text, /may be a typo of built-in "bash"/);
		assert.doesNotMatch(text, /MCP/);
	});

	void it("describes synchronous report waiting in the prompt when registered for a one-shot run", () => {
		const savedArgv = process.argv;

		process.argv = [savedArgv[0], savedArgv[1], "-p", "do the task"];

		try {
			const recorder = new ExtensionRecorder();

			registerSubagentCoreTools(recorder.api, (name) => name === "subagent", harnessRuntime().runtime);
			const tool = recorder.tools.get("subagent");

			if (!tool) throw new Error("subagent tool was not registered");

			assert.match(
				tool.promptSnippet ?? "",
				/every launch waits for the helper and returns its report as the tool result/,
			);
			assert.doesNotMatch(tool.promptSnippet ?? "", /Results arrive automatically as a steer message/);
		} finally {
			process.argv = savedArgv;
		}
	});

	void it("registers only policy-allowed tools, keeping subagent_kill unconditional", () => {
		const recorder = new ExtensionRecorder();

		registerSubagentCoreTools(recorder.api, (name) => !deniedTools.has(name), harnessRuntime().runtime);

		assert.equal(recorder.tools.has("subagent"), false, "a denied spawn tool must not register");
		assert.equal(recorder.tools.has("set_tab_title"), false, "a denied set_tab_title must not register");
		assert.equal(
			recorder.tools.has("subagent_kill"),
			true,
			"subagent_kill registers unconditionally: parents rely on it regardless of the spawn-tool denial",
		);
	});

	void it("registers every tool when the policy denies nothing", () => {
		const recorder = new ExtensionRecorder();

		registerSubagentCoreTools(recorder.api, () => true, harnessRuntime().runtime);

		for (const name of ["subagent", "subagent_kill"]) {
			assert.equal(recorder.tools.has(name), true, `${name} must register when the policy allows it`);
		}
	});

	void it("describes launch handling and the roster contract verbatim in the interactive prompt", () => {
		const recorder = new ExtensionRecorder();

		registerSubagentCoreTools(recorder.api, (name) => name === "subagent", harnessRuntime().runtime);
		const tool = recorder.tools.get("subagent");

		if (!tool) throw new Error("subagent tool was not registered");

		// Each pinned substring spans one or more string-concat joins; any `+ -> -`
		// flip in the interactive after-launch guidance breaks the sentence.
		assert.ok(
			(tool.promptSnippet ?? "").includes(
				"If a helper returns later, continue only with clearly independent work. " +
					"Do not redo delegated work and do not claim the helper's findings before its later message appears.\n" +
					"- If no safe independent work is clear, stop your response and wait for the later helper message.\n" +
					"- Ask the user only when there is a plausible next step but ownership is ambiguous.\n" +
					"Results arrive automatically as a steer message that starts a new turn. " +
					"Do not poll, sleep-read, or check session files \u2014 the harness handles delivery.\n",
			),
			"interactive after-launch guidance must survive concat intact",
		);
		assert.ok(
			(tool.description ?? "").includes(
				"Launch one or more named helper agents from the subagent roster. " +
					"Agent definitions own model, tools, context, UI mode, wait behavior, and completion lifecycle; " +
					"this call chooses the agent name(s), task(s), and titles. " +
					"Model/thinking are routing controls, not quality knobs; set them only when the user named concrete values.",
			),
			"tool description must survive concat intact",
		);
		assert.ok(
			(tool.promptSnippet ?? "").includes(
				"Subagents are separate helper processes you can launch to do work outside this chat turn.\n\n" +
					"Use this tool when a listed agent is a clear fit for specialist, complex, or parallel work. " +
					"Do small direct work yourself: quick answers, simple file reads, and tiny one-shot edits.\n\n",
			),
		);
		assert.ok(
			(tool.promptSnippet ?? "").includes(
				"How to call:\n" +
					"- Use exact roster names in agent fields.\n" +
					"- Always provide name and title. name is a machine handle: lower-kebab <scope>-<role>, 2-4 words, max 32 chars, e.g. auth-scout, diff-reviewer, session-tester. " +
					"title is human prose: sentence case, 3-8 words, e.g. Auth implementation map.\n" +
					"- If launching one helper, pass agent/name/title/task normally.\n" +
					"- If launching multiple helpers for one user request, make one subagent call with children:[...] so all helpers start before any waiting happens.\n" +
					"- If the user names multiple agents, include each named agent exactly once. Do not substitute one agent for another.\n" +
					"- Leave model/thinking unset unless the user named concrete values. Do not infer them from quality, depth, urgency, safety, or cost language.\n\n",
			),
		);
		assert.ok(
			(tool.promptSnippet ?? "").includes(
				"Writing tasks:\n" +
					"- Translate the user's request into each helper's task; do not change the work just because of the agent name.\n" +
					"- For non-trivial work, write readable Markdown with objective, scope, relevant files/facts, constraints, and requested output.\n" +
					"- For parallel helpers, make each task non-overlapping.\n\n",
			),
		);
	});

	void it("declares the model, thinking, and title field descriptions verbatim", () => {
		const props = parameterDescriptions();

		assert.equal(
			props.model?.description,
			"Model routing/cost control only. Omit unless the user named a concrete model for this launch. " +
				"Do not infer a model from quality, depth, urgency, safety, or cost language. " +
				"Never invent or upgrade models. Format: provider/model[:thinking]; copy a listed ref whole, including any `:thinking` suffix.",
		);
		assert.equal(
			props.thinking?.description,
			"Child runtime thinking level only. Omit unless the user named a concrete thinking level for this launch. " +
				"Do not infer thinking from quality, depth, urgency, safety, or cost language. " +
				"Use a thinking level supported by the selected model and the installed Pi version.",
		);
		assert.match(props.title?.description ?? "", /sentence case, 3-8 words/);
	});

	void it("joins every child's launch warning into one prefix separated by blank lines", async () => {
		const launched: SubagentParamsInput[] = [];
		const recorder = new ExtensionRecorder();
		const base = harnessRuntime();

		const runtime: SubagentToolRuntime = {
			...base.runtime,
			loadAgentDefaults: (agent) =>
				agent === "worker-b" ? { spawning: true, tools: "baash" } : { spawning: true, tools: "bashh" },
			launchBackgroundSubagent: async (params) => {
				launched.push(params);

				return makeRunning(params);
			},
			launchSubagent: async (params) => {
				launched.push(params);

				return makeRunning(params);
			},
		};

		registerSubagentCoreTools(recorder.api, (name) => name === "subagent", runtime);
		const tool = recorder.tools.get("subagent");

		if (!tool) throw new Error("subagent tool was not registered");

		const result = await tool.execute(
			"call-warn-batch",
			{ children: [child("warn-one"), { ...child("warn-two"), agent: "worker-b" }] },
			undefined,
			undefined,
			executeContext,
		);

		const text = result.content.find((block) => block.type === "text");

		assert.match(text?.text ?? "", /Warning: tool "bashh"/);
		assert.match(text?.text ?? "", /Warning: tool "baash"/);
		assert.ok(text?.text?.includes("\n\n"), "the two warnings must be separated by a blank line");
		assert.equal(launched.length, 2, "warnings must not block the batch");
	});

	void it("refuses a batch above the configured spawn width before launching anything", async () => {
		const { launched, tool } = registerSubagentTool();
		const savedWidth = process.env.PI_SUBAGENT_SPAWN_WIDTH;

		process.env.PI_SUBAGENT_SPAWN_WIDTH = "2";
		initializeSpawnWidthForSession();

		try {
			const result = await tool.execute(
				"call-width-batch",
				{ children: [child("w-one"), child("w-two"), child("w-three")] },
				undefined,
				undefined,
				executeContext,
			);

			const text = result.content.find((block) => block.type === "text");

			assert.match(text?.text ?? "", /batch of 3 subagents exceeds the spawn width limit of 2/);
			assert.deepEqual(result.details, { error: "spawn_width" });
			assert.equal(launched.length, 0, "an over-wide batch must not launch any child");
		} finally {
			if (savedWidth === undefined) delete process.env.PI_SUBAGENT_SPAWN_WIDTH;
			else process.env.PI_SUBAGENT_SPAWN_WIDTH = savedWidth;

			initializeSpawnWidthForSession();
		}
	});

	void it("refuses a launch when every spawn width slot is busy", async () => {
		const { launched, tool } = registerSubagentTool();
		const savedWidth = process.env.PI_SUBAGENT_SPAWN_WIDTH;

		process.env.PI_SUBAGENT_SPAWN_WIDTH = "1";
		initializeSpawnWidthForSession();
		assert.equal(tryAcquireSlots(1, 1), true, "setup: one slot must be acquirable at width 1");

		try {
			const result = await tool.execute("call-width-full", child("w-solo"), undefined, undefined, executeContext);

			const text = result.content.find((block) => block.type === "text");

			assert.match(text?.text ?? "", /Spawn width limit reached \(1\/1 slots busy\)/);
			assert.deepEqual(result.details, { error: "spawn_width" });
			assert.equal(launched.length, 0, "no child may launch when no slot is free");
		} finally {
			releaseSlots(1);

			if (savedWidth === undefined) delete process.env.PI_SUBAGENT_SPAWN_WIDTH;
			else process.env.PI_SUBAGENT_SPAWN_WIDTH = savedWidth;

			initializeSpawnWidthForSession();
		}
	});

	void it("refuses a launch that has no task before starting anything", async () => {
		const { launched, tool } = registerSubagentTool();
		const { task: _task, ...withoutTask } = child("taskless-scout");

		await assert.rejects(tool.execute("call-3", withoutTask, undefined, undefined, executeContext), /task is required/);
		assert.equal(launched.length, 0);
	});

	void it("validates an empty children array as a single launch instead of a silent empty batch", async () => {
		const { launched, tool } = registerSubagentTool();

		await assert.rejects(
			tool.execute("call-4", { children: [] }, undefined, undefined, executeContext),
			/is required for subagent launches/,
		);
		assert.equal(launched.length, 0, "nothing may launch from an empty batch");
	});

	void it("reads launch fields of a tool_call input and rejects a wrong-typed one", () => {
		assert.deepEqual(readSubagentCallInput({ agent: "scout", cwd: "/work", async: false }), {
			agent: "scout",
			cwd: "/work",
			async: false,
		});

		assert.equal(readSubagentCallInput({ agent: 7 }), undefined);
		assert.equal(readSubagentCallInput({ ...child("bad-name"), name: 7 }), undefined);
		assert.equal(readSubagentCallInput({ async: "false" }), undefined);
	});

	void it("classifies a params object as launchable only when every launch field is a string", () => {
		assert.equal(hasRequiredLaunchFields(child("complete")), true);
		assert.equal(hasRequiredLaunchFields({ ...child("no-task"), task: undefined }), false);
		assert.equal(hasRequiredLaunchFields({ ...child("no-name"), name: undefined }), false);
		assert.equal(hasRequiredLaunchFields({ task: "only task" }), false);
	});

	void it("keeps structured result details and overlays the child's launch fields", () => {
		const childInput = child("batch-one");

		const merged = buildBatchChildDetails(
			{ content: [], details: { outputTokens: 12, name: "result-name" } },
			childInput,
		);

		assert.deepEqual(merged, {
			outputTokens: 12,
			name: "result-name",
			task: "Task for batch-one",
			title: "Title for batch-one",
			agent: "worker-a",
		});
	});

	void it("falls back to garbage-free details and the child's name when the result carries neither", () => {
		const merged = buildBatchChildDetails({ content: [], details: "garbage" }, child("batch-two"));

		assert.deepEqual(merged, {
			task: "Task for batch-two",
			title: "Title for batch-two",
			agent: "worker-a",
			name: "batch-two",
		});
	});

	void it("prefers a string result name over the child's, and tolerates a missing child", () => {
		const named = buildBatchChildDetails({ content: [], details: { name: "result-name" } }, undefined);

		assert.deepEqual(named, { name: "result-name", task: undefined, title: undefined, agent: undefined });

		// Only an absent result name falls back; an empty one is still the result's own name.
		const emptyName = buildBatchChildDetails({ content: [], details: { name: "" } }, child("batch-three"));

		assert.equal(emptyName.name, "");

		const unnamed = buildBatchChildDetails({ content: [], details: {} }, undefined);

		assert.deepEqual(unnamed, { name: undefined, task: undefined, title: undefined, agent: undefined });

		const nonStringName = buildBatchChildDetails({ content: [], details: { name: 7 } }, child("batch-three"));

		assert.equal(nonStringName.name, "batch-three");
	});
});
