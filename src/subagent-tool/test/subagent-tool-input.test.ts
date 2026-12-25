import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import { toolContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { isolateAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

import { classifySingleLaunchCall } from "../batch-classifier.ts";
import { buildBatchChildDetails } from "../subagent-batch-launch.ts";
import { hasRequiredLaunchFields } from "../subagent-call-input.ts";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../subagent-tools.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../../types.ts";
import { initializeSpawnWidthForSession, releaseSlots, tryAcquireSlots } from "../../child-run/spawn-width.ts";
import { isSubagentBatchStopRequested, resetSubagentBatchStopRequest } from "../../child-run/coordinator-turn-stop.ts";
import { resetSubagentState } from "../../../test/support/running-subagents.ts";

const deniedTools = new Set(["subagent"]);

function parameterDescriptions() {
	const recorder = new ExtensionRecorder();

	registerSubagentCoreTools(recorder.api, (name) => name === "subagent", harnessRuntime().runtime);
	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	const schema: { parameters?: { properties?: Record<string, { description?: string }> } } = JSON.parse(
		JSON.stringify(tool),
	);

	return schema.parameters?.properties ?? {};
}

function makeRunning(params: SubagentParamsInput) {
	const running: RunningSubagent = {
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

	return running;
}

function harnessRuntime() {
	const launched: SubagentParamsInput[] = [];

	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({ spawning: true }),
		launchBackgroundSubagent: async (params) => {
			launched.push(params);

			return makeRunning(params);
		},
		launchSubagent: async (params) => {
			launched.push(params);

			return makeRunning(params);
		},
		launchVerifiedFanOut: async () => {
			throw new Error("this suite launches no verified run");
		},
		watchBackgroundSubagent: async () => new Promise<SubagentResult>(() => {}),
		watchSubagent: async () => new Promise<SubagentResult>(() => {}),
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
		stopRunningSubagent: async () => {},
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
	afterEach(() => resetSubagentState());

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

	void it("describes later reports and the open run when registered for a print-mode run with the durable turn", () => {
		const savedArgv = process.argv;

		process.argv = [savedArgv[0], savedArgv[1], "-p", "do the task"];

		try {
			const recorder = new ExtensionRecorder();

			registerSubagentCoreTools(recorder.api, (name) => name === "subagent", harnessRuntime().runtime);
			const tool = recorder.tools.get("subagent");

			if (!tool) throw new Error("subagent tool was not registered");

			assert.match(tool.promptSnippet ?? "", /arrives by itself as a steer message/);
			assert.match(
				tool.promptSnippet ?? "",
				/This one-shot run stays open until every subagent you launched has reported/,
			);
			assert.doesNotMatch(tool.promptSnippet ?? "", /every launch waits for the subagent/);
		} finally {
			process.argv = savedArgv;
		}
	});

	void it("describes synchronous report waiting in the prompt when registered for a one-shot run without the durable turn", () => {
		const savedArgv = process.argv;

		process.argv = [savedArgv[0], savedArgv[1], "-p", "do the task"];
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";

		try {
			const recorder = new ExtensionRecorder();

			registerSubagentCoreTools(recorder.api, (name) => name === "subagent", harnessRuntime().runtime);
			const tool = recorder.tools.get("subagent");

			if (!tool) throw new Error("subagent tool was not registered");

			assert.match(
				tool.promptSnippet ?? "",
				/every launch waits for the subagent and returns its report as the tool result/,
			);
			assert.doesNotMatch(tool.promptSnippet ?? "", /arrives by itself as a steer message/);
		} finally {
			process.argv = savedArgv;
		}
	});

	void it("registers only policy-allowed tools, keeping subagent_kill unconditional", () => {
		const recorder = new ExtensionRecorder();

		registerSubagentCoreTools(recorder.api, (name) => !deniedTools.has(name), harnessRuntime().runtime);

		assert.equal(recorder.tools.has("subagent"), false, "a denied spawn tool must not register");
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

		assert.ok(
			(tool.promptSnippet ?? "").includes(
				"After launch:\n" +
					"- If a subagent reports later, do only clearly independent work until then; if none is clearly safe, end your response. " +
					"Do not redo delegated work. Do not claim its findings before the report appears.\n" +
					"- The report arrives by itself as a steer message that starts a new turn. Do not poll, sleep, or read session files for it.\n" +
					"- Ask the user only when a next step is plausible but its owner is unclear.\n" +
					"After a later_message launch, the runtime may stop after this tool batch so the report can enter this chat.",
			),
			"interactive after-launch guidance must survive concat intact",
		);
		assert.ok(
			(tool.description ?? "").includes(
				"Launch subagents from agents in the subagent roster. " +
					"The agent definition sets model, tools, context, UI mode, wait behavior, and lifecycle; this call picks agent, name, title, and task. " +
					"Set model or thinking only when the user names a concrete value. " +
					"Never infer them from quality, depth, urgency, safety, or cost language.",
			),
			"tool description must survive concat intact",
		);
		assert.ok(
			(tool.promptSnippet ?? "").includes(
				"Subagents are separate Pi processes that work outside this chat turn. " +
					"Use one when a listed agent clearly fits specialist, complex, or parallel work. " +
					"Do quick answers, simple file reads, and tiny one-shot edits yourself. " +
					"Follow the roster fields in <subagents>; its <rules> define them.\n",
			),
		);
		assert.ok(
			(tool.promptSnippet ?? "").includes(
				"How to call:\n" +
					"- One subagent: set agent, name, title, and task.\n" +
					"- Several subagents for one request: make one call with children[], so all start before any waiting. " +
					"A task they share goes in the top-level task once.\n" +
					"- If the user names several agents, launch each named agent exactly once. Do not substitute one agent for another.\n",
			),
		);
		assert.ok(
			(tool.promptSnippet ?? "").includes(
				"Writing tasks:\n" +
					"- Translate the user's request into each subagent's task; do not change the work because of the agent name.\n" +
					"- Write non-trivial tasks in Markdown with objective, scope, relevant files/facts, constraints, and requested output; use one line only for trivial work.\n" +
					"- Give parallel subagents non-overlapping tasks, unless the same work should go to several models.\n",
			),
		);
	});

	void it("declares the model, thinking, and title field descriptions verbatim", () => {
		const props = parameterDescriptions();

		assert.equal(
			props.model?.description,
			"Omit unless the user named a model for this launch. Copy the ref whole: provider/model[:thinking]. Never invent or upgrade one.",
		);
		assert.equal(
			props.thinking?.description,
			"Omit unless the user named a thinking level for this launch. Use one the model and Pi support.",
		);
		assert.match(props.title?.description ?? "", /sentence case, 3-8 words/);
		assert.match(props.name?.description ?? "", /Do not use generic names or prose/);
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

			assert.match(
				text?.text ?? "",
				/this launch needs 3 subagent slots, but the limit is 2\. Launch fewer children in one call\./,
			);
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

			assert.match(
				text?.text ?? "",
				/this launch needs 1 subagent slot, but only 0 of 1 are free\. Wait for a running subagent to report; subagent_kill frees a slot at once\./,
			);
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

	void it("gives every batch child the top-level task, followed by the child's own task", async () => {
		const { launched, tool } = registerSubagentTool();
		const { task: _task, ...sharedOnly } = child("shared-scout");

		await tool.execute(
			"call-shared",
			{ task: "Shared brief", children: [sharedOnly, { ...child("angle-scout"), task: "Angle: tokens" }] },
			undefined,
			undefined,
			executeContext,
		);

		assert.deepEqual(
			launched.map((params) => [params.name, params.task]),
			[
				["shared-scout", "Shared brief"],
				["angle-scout", "Shared brief\n\nAngle: tokens"],
			],
		);
	});

	void it("gives a batch child the shared task once when its own task repeats it", async () => {
		const { launched, tool } = registerSubagentTool();

		await tool.execute(
			"call-repeat",
			{
				task: "Shared brief",
				children: [
					{ ...child("repeat-scout"), task: "Shared brief" },
					{ ...child("extend-scout"), task: "Shared brief\n\nAngle: tokens" },
				],
			},
			undefined,
			undefined,
			executeContext,
		);

		assert.deepEqual(
			launched.map((params) => params.task),
			["Shared brief", "Shared brief\n\nAngle: tokens"],
		);
	});

	void it("passes task text through unchanged and gives a repeated shared task once across line-break styles", async () => {
		const { launched, tool } = registerSubagentTool();

		await tool.execute(
			"call-bytes",
			{ children: [{ ...child("indent-scout"), task: "    indented first line\nend  " }] },
			undefined,
			undefined,
			executeContext,
		);
		await tool.execute(
			"call-crlf",
			{
				task: "Shared brief",
				children: [
					{ ...child("crlf-scout"), task: "Shared brief\r\n\r\nAngle: tokens" },
					{ ...child("code-scout"), task: "    indented own line" },
				],
			},
			undefined,
			undefined,
			executeContext,
		);

		assert.deepEqual(
			launched.map((params) => params.task),
			["    indented first line\nend  ", "Shared brief\n\nAngle: tokens", "Shared brief\n\n    indented own line"],
		);
	});

	void it("names the child and the top level when a batch child has no agent", async () => {
		const { launched, tool } = registerSubagentTool();
		const { agent: _agent, ...agentless } = child("agentless-scout");

		await assert.rejects(
			tool.execute(
				"call-agentless",
				{ children: [child("listed-scout"), agentless] },
				undefined,
				undefined,
				executeContext,
			),
			/child "agentless-scout" has no agent\. Give it one, or set agent once at the top level\./,
		);
		assert.equal(launched.length, 0);
	});

	void it("keeps the shared task when its text only occurs inside a child's unrelated task", async () => {
		const { launched, tool } = registerSubagentTool();

		await tool.execute(
			"call-substring",
			{
				task: "test",
				children: [
					{ ...child("latest-scout"), task: "Review latest results" },
					{ ...child("prefix-scout"), task: "testing is done; summarize it" },
				],
			},
			undefined,
			undefined,
			executeContext,
		);

		assert.deepEqual(
			launched.map((params) => params.task),
			["test\n\nReview latest results", "test\n\ntesting is done; summarize it"],
		);
	});

	void it("refuses a name or title at the top level of a batch, where they would name a child that never starts", async () => {
		const { launched, tool } = registerSubagentTool();
		const { task: _task, ...strayChild } = child("stray-scout");

		await assert.rejects(
			tool.execute(
				"call-stray",
				{ ...strayChild, task: "Shared brief", children: [child("listed-scout")] },
				undefined,
				undefined,
				executeContext,
			),
			/with children\[\], the top level takes only what every child shares \(task, agent, model, thinking\)\. Move name, title into a children item\./,
		);
		assert.equal(launched.length, 0);
	});

	void it("gives every batch child the top-level agent, model and thinking unless the child sets its own", async () => {
		const { launched, tool } = registerSubagentTool();
		const { agent: _agent, ...agentless } = child("shared-agent-scout");

		await tool.execute(
			"call-shared-agent",
			{
				agent: "worker-a",
				model: "provider/shared",
				thinking: "low",
				children: [
					agentless,
					{ ...child("own-agent-scout"), agent: "worker-b", model: "provider/own", thinking: "high" },
				],
			},
			undefined,
			undefined,
			executeContext,
		);

		assert.deepEqual(
			launched.map((params) => [params.name, params.agent, params.model, params.thinking]),
			[
				["shared-agent-scout", "worker-a", "provider/shared", "low"],
				["own-agent-scout", "worker-b", "provider/own", "high"],
			],
		);
	});

	void it("refuses a batch child with no task of its own and no top-level task before starting anything", async () => {
		const { launched, tool } = registerSubagentTool();
		const { task: _task, ...taskless } = child("taskless-scout");

		await Promise.all(
			[{}, { task: "  " }].map((shared) =>
				assert.rejects(
					tool.execute(
						"call-taskless",
						{ ...shared, children: [child("tasked-scout"), taskless] },
						undefined,
						undefined,
						executeContext,
					),
					/child "taskless-scout" has no task\. Give it a task, or put a shared task at the top level\./,
				),
			),
		);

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

	void it("reads the agent and cwd of a tool_call input and ignores a call without a known agent", () => {
		const loaded: Array<{ agent: string; cwd: string | undefined }> = [];

		const requestsStop = (input: ToolCallEvent["input"]) => {
			resetSubagentBatchStopRequest();
			classifySingleLaunchCall(
				input,
				(agent, cwd) => {
					loaded.push({ agent, cwd });

					return agent === "scout" ? { async: true } : null;
				},
				() => false,
			);
			const requested = isSubagentBatchStopRequested();
			resetSubagentBatchStopRequest();

			return requested;
		};

		assert.equal(requestsStop({ agent: "scout", cwd: "/work", async: false }), true);
		assert.deepEqual(loaded, [{ agent: "scout", cwd: "/work" }]);
		assert.equal(requestsStop({ agent: 7 }), false);
		assert.equal(requestsStop({ async: "false" }), false);
		assert.equal(requestsStop({ agent: "missing" }), false);
		assert.equal(requestsStop({ children: [{ agent: "scout" }] }), false);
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

	void it("prefers a string result name over the child's, and keeps an empty one", () => {
		const named = buildBatchChildDetails({ content: [], details: { name: "result-name" } }, child("batch-three"));

		assert.equal(named.name, "result-name");

		const emptyName = buildBatchChildDetails({ content: [], details: { name: "" } }, child("batch-three"));

		assert.equal(emptyName.name, "");

		const unnamed = buildBatchChildDetails({ content: [], details: {} }, child("batch-three"));

		assert.equal(unnamed.name, "batch-three");

		const nonStringName = buildBatchChildDetails({ content: [], details: { name: 7 } }, child("batch-three"));

		assert.equal(nonStringName.name, "batch-three");
	});
});
