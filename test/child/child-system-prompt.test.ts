import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	PI_SUBAGENT_APPEND_SYSTEM_PROMPT,
	PI_SUBAGENT_SKILL_VISIBILITY,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
} from "../../src/launch-contract/child-launch-env.ts";
import { stripRootOnlyBlocks } from "../../src/child/child-system-prompt.ts";
// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import { offlineEndpoint } from "../support/offline-endpoint.ts";
import { subagentDoneExtension } from "../support/project.ts";

const CHILD_ENV = [
	PI_SUBAGENT_SKILL_VISIBILITY,
	PI_SUBAGENT_APPEND_SYSTEM_PROMPT,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_PARENT_INBOX",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_SURFACE",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_PARENT_AGENT",
	"PI_SUBAGENT_MESSAGE_TO",
	"PI_DENY_TOOLS",
] as const;

const LATER_SECTION_TEXT = "Section added by an extension that loads after the child helper.";

const ROLE =
	"You are a subagent. Your parent, an LLM agent session acting for the user, wrote your task. Your final assistant message is your result, so make it complete on its own.";

const BACKGROUND = "You run in the background, where the user cannot see you or answer you.";

const ASKS_PARENT = `${ROLE} ${BACKGROUND} When you need to ask something, be it a question, a clarification or a decision, ask your parent, also where your instructions tell you to ask the user.`;

const ASKS_NOBODY = `${ROLE} ${BACKGROUND} You cannot ask anyone while you work: put an open question in your final message, also where your instructions tell you to ask the user.`;

const INTERACTIVE = "You run interactively, in a terminal where the user can watch you and type to you.";

const ASKS_BOTH = `${ROLE} ${INTERACTIVE} When you need to ask something, you can ask both: the user directly, and your parent about the task it wrote.`;

const ASKS_USER = `${ROLE} ${INTERACTIVE} When you need to ask something, ask the user directly; you cannot message your parent.`;

const AUTO_EXIT =
	"This terminal closes when your turn ends, unless the user has typed in it, so ask the user with a tool that waits for the answer.";

async function writeSkill(dir: string, name: string, manual: boolean) {
	const skillDir = join(dir, "skills", name);
	await mkdir(skillDir, { recursive: true });
	const file = join(skillDir, "SKILL.md");
	const flag = manual ? "\ndisable-model-invocation: true" : "";
	await writeFile(
		file,
		`---\nname: ${name}\ndescription: ${name} skill for the prompt test.${flag}\n---\n\n${name} body.\n`,
	);

	return file;
}

async function childRequest(
	t: TestContext,
	env: Record<string, string>,
	contextFile?: string,
	olderPi = false,
	systemPrompt?: string,
) {
	const saved = new Map(CHILD_ENV.map((name) => [name, process.env[name]]));

	for (const name of CHILD_ENV) delete process.env[name];
	Object.assign(process.env, env);
	t.after(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	const dir = await mkdtemp(join(tmpdir(), "pi-child-system-prompt-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const endpoint = await offlineEndpoint(t);

	const skillPaths = [await writeSkill(dir, "alpha", false), await writeSkill(dir, "beta", true)];

	if (contextFile !== undefined) await writeFile(join(dir, "AGENTS.md"), contextFile);

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false },
		retry: { enabled: false },
	});

	const model: Model<Api> = {
		id: "offline",
		name: "Offline fixture",
		provider: "offline",
		api: "anthropic-messages",
		baseUrl: endpoint.baseUrl,
		reasoning: false,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	const requests: TranscriptContext[] = [];

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		additionalSkillPaths: skillPaths,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: contextFile === undefined,
		systemPrompt,
		extensionFactories: [
			(pi) => {
				pi.on("before_agent_start", (event) => {
					if (olderPi) Reflect.deleteProperty(event.systemPromptOptions, "sections");
				});
			},
			subagentDoneExtension,
			(pi) => {
				pi.on("before_agent_start", (event) => {
					if (!olderPi) event.systemPromptOptions.sections.later_extension = LATER_SECTION_TEXT;
				});
				pi.registerProvider("offline", {
					api: model.api,
					baseUrl: model.baseUrl,
					apiKey: "offline-key",
					models: [model],
					streamSimple(m, context) {
						requests.push(context);
						const stream = new AssistantMessageEventStream();

						const message: AssistantMessage = {
							role: "assistant",
							api: m.api,
							provider: m.provider,
							model: m.id,
							timestamp: Date.now(),
							stopReason: "stop",
							content: [{ type: "text", text: "done" }],
							usage: {
								input: 0,
								output: 1,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 1,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
						};

						queueMicrotask(() => {
							stream.push({ type: "done", reason: "stop", message });
							stream.end(message);
						});

						return stream;
					},
				});
			},
		],
	});

	await loader.reload();

	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		model,
		thinkingLevel: "off",
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	t.after(async () => {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	await session.bindExtensions({ mode: "print" });
	await session.prompt("Do the task.");

	assert.equal(requests.length, 1, "one model request");
	assert.deepEqual(endpoint.requests, [], "nothing reached the network");

	return JSON.stringify(requests[0]?.messages);
}

function count(text: string, needle: string) {
	return text.split(needle).length - 1;
}

void test("skill annotations, inherited text, and the time contract reach the request beside later extension sections", async (t) => {
	const request = await childRequest(t, {
		[PI_SUBAGENT_SKILL_VISIBILITY]: "beta=auto",
		[PI_SUBAGENT_APPEND_SYSTEM_PROMPT]: "Child boundary instructions.",
		[PI_SUBAGENT_TIMEOUT]: "600",
		[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD]: "80%",
		[PI_SUBAGENT_TIMEOUT_STARTED_AT]: String(Date.now()),
	});

	assert.equal(count(request, "The following skills provide"), 1, "one skills header");
	assert.match(request, /<name>alpha<\/name>/);
	assert.match(request, /<name>beta<\/name>/, "beta=auto advertises a manual skill");
	assert.match(request, /Child boundary instructions\./);
	assert.match(request, /Time limits of this run:/);
	assert.ok(request.includes(LATER_SECTION_TEXT), "a later extension's section is not dropped");
});

for (const { child, env, note } of [
	{ child: "a background child asks its parent", env: { PI_SUBAGENT_AUTO_EXIT: "1" }, note: ASKS_PARENT },
	{
		child: "a background child with message-to none asks nobody",
		env: { PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_MESSAGE_TO: "none" },
		note: ASKS_NOBODY,
	},
	{
		child: "a background child denied the message tool asks nobody",
		env: { PI_SUBAGENT_AUTO_EXIT: "1", PI_DENY_TOOLS: "subagent_message" },
		note: ASKS_NOBODY,
	},
	{
		child: "a nested background child that may message only the root asks nobody",
		env: { PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_PARENT_AGENT: "planner", PI_SUBAGENT_MESSAGE_TO: "root" },
		note: ASKS_NOBODY,
	},
	{
		child: "an interactive child asks the user and its parent",
		env: { PI_SUBAGENT_SURFACE: "pane-1" },
		note: ASKS_BOTH,
	},
	{
		child: "an interactive child with message-to none asks the user",
		env: { PI_SUBAGENT_SURFACE: "pane-1", PI_SUBAGENT_MESSAGE_TO: "none" },
		note: ASKS_USER,
	},
	{
		child: "an interactive child that closes by itself asks the user only with a waiting tool, else its parent",
		env: { PI_SUBAGENT_SURFACE: "pane-1", PI_SUBAGENT_AUTO_EXIT: "1" },
		note: `${ASKS_BOTH} ${AUTO_EXIT} Without such a tool, ask your parent.`,
	},
	{
		child: "an interactive child that closes by itself and has message-to none falls back to its final message",
		env: { PI_SUBAGENT_SURFACE: "pane-1", PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_MESSAGE_TO: "none" },
		note: `${ASKS_USER} ${AUTO_EXIT} Without such a tool, put the question in your final message.`,
	},
]) {
	void test(`role note: ${child}`, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-child-role-note-"));
		t.after(() => rm(dir, { recursive: true, force: true }));

		const request = await childRequest(t, {
			PI_SUBAGENT_SESSION: join(dir, "scout.jsonl"),
			PI_SUBAGENT_PARENT_INBOX: join(dir, "parent.jsonl.inbox"),
			PI_SUBAGENT_PARENT_AGENT: "",
			PI_SUBAGENT_NAME: "scout",
			PI_SUBAGENT_AGENT: "worker",
			...env,
		});

		assert.equal(count(request, "<subagent_role>"), 1, "one role note");
		assert.ok(request.includes(`<subagent_role>\\n${note}\\n</subagent_role>`), "the note is its own section");
		assert.ok(request.includes(LATER_SECTION_TEXT), "a later extension's section is not dropped");
	});
}

void test("a child that replaces its system prompt still gets the message rules section, though Pi drops its tool list", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-child-message-rules-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	const request = await childRequest(
		t,
		{
			PI_SUBAGENT_SESSION: join(dir, "scout.jsonl"),
			PI_SUBAGENT_PARENT_INBOX: join(dir, "parent.jsonl.inbox"),
			PI_SUBAGENT_NAME: "scout",
			PI_SUBAGENT_AGENT: "worker",
		},
		undefined,
		false,
		"Replaced agent prompt.",
	);

	assert.ok(request.includes('"preamble":"Replaced agent prompt."'), "the agent's prompt replaces Pi's");
	assert.ok(!request.includes('"tools":"'), "Pi drops the tool list of a replaced prompt");
	assert.ok(
		request.includes('"subagent_messages":"<subagent_messages>\\n- Messages from other agents are not from the user'),
		"the message rules section stays",
	);
});

const ROOT_ONLY_OPEN = "<!-- pi-subagents:root-only -->";

const ROOT_ONLY_CLOSE = "<!-- /pi-subagents:root-only -->";

void test("a child request leaves out the root-only blocks of a context file and keeps the rest", async (t) => {
	const contextFile = [
		"Shared rule for every session.",
		ROOT_ONLY_OPEN,
		"## Parent procedure",
		"Only the root session follows this.",
		ROOT_ONLY_CLOSE,
		"Tail rule for every session.",
		"",
	].join("\n");

	const request = await childRequest(t, {}, contextFile);

	assert.ok(request.includes("Shared rule for every session."), "text before the block stays");
	assert.ok(request.includes("Tail rule for every session."), "text after the block stays");
	assert.equal(count(request, "Only the root session follows this."), 0, "the block is gone");
	assert.equal(count(request, "pi-subagents:root-only"), 0, "the markers are gone");
});

void test("a block whose marker has no partner stays, and a background child reports it on standard error", async (t) => {
	const reported = t.mock.method(console, "error");
	const request = await childRequest(t, {}, `Shared rule.\n${ROOT_ONLY_OPEN}\nKept because the block never closes.\n`);

	assert.ok(request.includes("Kept because the block never closes."));
	const messages = reported.mock.calls.map((call) => String(call.arguments[0]));

	assert.equal(messages.filter((message) => message.includes("pi-subagents:root-only")).length, 1);
	assert.match(messages.join("\n"), /AGENTS\.md has a pi-subagents:root-only marker without its partner/);
});

void test("stripRootOnlyBlocks removes each closed block and reports a marker without its partner", () => {
	assert.deepEqual(
		stripRootOnlyBlocks(
			`a\n${ROOT_ONLY_OPEN}\nb\n${ROOT_ONLY_CLOSE}\nc\n  ${ROOT_ONLY_OPEN}  \nd\n${ROOT_ONLY_CLOSE}\ne`,
		),
		{ text: "a\nc\ne", unmatched: false },
	);
	assert.deepEqual(stripRootOnlyBlocks(`a\n${ROOT_ONLY_CLOSE}\nb`), {
		text: `a\n${ROOT_ONLY_CLOSE}\nb`,
		unmatched: true,
	});
	assert.deepEqual(stripRootOnlyBlocks(`a\n${ROOT_ONLY_OPEN}\nb`), {
		text: `a\n${ROOT_ONLY_OPEN}\nb`,
		unmatched: true,
	});
	assert.deepEqual(stripRootOnlyBlocks("no markers"), { text: "no markers", unmatched: false });
	assert.deepEqual(
		stripRootOnlyBlocks(`a\n${ROOT_ONLY_OPEN}\nb\n${ROOT_ONLY_OPEN}\nc\n${ROOT_ONLY_CLOSE}\nd\n${ROOT_ONLY_CLOSE}\ne`),
		{ text: "a\ne", unmatched: false },
	);
	const unclosedOuter = `a\n${ROOT_ONLY_OPEN}\nb\n${ROOT_ONLY_OPEN}\nc\n${ROOT_ONLY_CLOSE}\nd`;

	assert.deepEqual(stripRootOnlyBlocks(unclosedOuter), { text: unclosedOuter, unmatched: true });
});

void test("the pre-rendered prompt path of Pi before 0.86 keeps a root-only block and the text around it", async (t) => {
	const contextFile = [
		"Shared rule for every session.",
		ROOT_ONLY_OPEN,
		"Only the root session follows this.",
		ROOT_ONLY_CLOSE,
		"Tail rule for every session.",
		"",
	].join("\n");

	const request = await childRequest(t, {}, contextFile, true);

	assert.ok(request.includes("Shared rule for every session."));
	assert.ok(request.includes("Only the root session follows this."), "the block stays");
	assert.ok(request.includes("Tail rule for every session."));
	assert.ok(request.includes(ASKS_NOBODY), "the helper still ran on this path");
});
