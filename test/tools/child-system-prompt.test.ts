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
import { PI_SUBAGENT_APPEND_SYSTEM_PROMPT } from "../../src/launch/append-system.ts";
import { PI_SUBAGENT_SKILL_VISIBILITY } from "../../src/launch/skill-visibility.ts";
import {
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
	PI_SUBAGENT_TIMEOUT_WRAP_UP,
} from "../../src/tools/timeout-reminders.ts";
import { stripRootOnlyBlocks } from "../../src/tools/child-system-prompt.ts";
// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import { subagentDoneExtension } from "../support/project.ts";

/**
 * The child's prompt changes through a real Pi session, no model: the mandatory
 * child extension loads first, as on every generated launch, and a later
 * extension adds its own prompt section, as the MCP extension and tool adapters
 * do. The offline provider records the request the model would receive.
 */
const CHILD_ENV = [
	PI_SUBAGENT_SKILL_VISIBILITY,
	PI_SUBAGENT_APPEND_SYSTEM_PROMPT,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WRAP_UP,
] as const;

const LATER_SECTION_TEXT = "Section added by an extension that loads after the child helper.";

/**
 * The role note of every child, as the design settled it: it states only facts that hold for every child, so it
 * names no tool the child may lack (messaging rules stay with the `subagent_message` tool).
 */
const ROLE_NOTE =
	"You are a subagent. Your parent, an LLM agent session acting for the user, wrote your task. Your final assistant message is your result, so make it complete on its own.";

async function writeSkill(dir: string, name: string, manual: boolean): Promise<string> {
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

/**
 * Run one prompt in a child-shaped session and return the request the provider received. With `contextFile`, the
 * session loads that text as its `AGENTS.md`. With `olderPi`, the prompt options reach the child helper without
 * `sections`, as Pi before 0.86 passes them, so the helper takes its pre-rendered prompt path.
 */
async function childRequest(
	t: TestContext,
	env: Record<string, string>,
	contextFile?: string,
	olderPi = false,
): Promise<string> {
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
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in child system prompt tests");
	});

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
		baseUrl: "https://invalid.example",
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

	return JSON.stringify(requests[0]?.messages);
}

function count(text: string, needle: string): number {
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
	assert.match(request, /Time-budget contract for this child sub-agent invocation/);
	assert.ok(request.includes(LATER_SECTION_TEXT), "a later extension's section is not dropped");
});

void test("every child request carries the role note once, in its own section, beside later sections", async (t) => {
	const request = await childRequest(t, {});

	assert.equal(count(request, ROLE_NOTE), 1, "one role note");
	// The request is JSON text, so the section's line breaks appear as \n escapes.
	assert.ok(request.includes(`<subagent_role>\\n${ROLE_NOTE}\\n</subagent_role>`), "the note is its own section");
	assert.ok(request.includes(LATER_SECTION_TEXT), "a later extension's section is not dropped");
});

void test("wrap-up mode adds its notice to the time contract without dropping later sections", async (t) => {
	const request = await childRequest(t, {
		[PI_SUBAGENT_TIMEOUT]: "600",
		[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD]: "80%",
		[PI_SUBAGENT_TIMEOUT_STARTED_AT]: String(Date.now()),
		[PI_SUBAGENT_TIMEOUT_WRAP_UP]: "1",
	});

	assert.match(request, /Time-limit wrap-up mode is active/);
	assert.ok(request.includes(LATER_SECTION_TEXT), "a later extension's section is not dropped");
	assert.equal(count(request, "Time-budget contract for this child sub-agent invocation"), 1);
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
	const reported = t.mock.method(console, "error", () => {});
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
	// Blocks nest: the outermost pair decides, so text after an inner close is still inside the block.
	assert.deepEqual(
		stripRootOnlyBlocks(`a\n${ROOT_ONLY_OPEN}\nb\n${ROOT_ONLY_OPEN}\nc\n${ROOT_ONLY_CLOSE}\nd\n${ROOT_ONLY_CLOSE}\ne`),
		{ text: "a\ne", unmatched: false },
	);
	// An outer block that never closes keeps all of its text, the closed inner block included.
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

	// That prompt does not mark where a context file ends, so the helper filters nothing on this path.
	assert.ok(request.includes("Shared rule for every session."));
	assert.ok(request.includes("Only the root session follows this."), "the block stays");
	assert.ok(request.includes("Tail rule for every session."));
	assert.ok(request.includes(ROLE_NOTE), "the helper still ran on this path");
});
