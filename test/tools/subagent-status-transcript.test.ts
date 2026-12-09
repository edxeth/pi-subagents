import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import {
	DefaultPackageManager,
	formatSkillsForPrompt,
	loadSkills,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { chargeObservationBytes, OBSERVATION_RUN_BYTES } from "../../src/runtime/observation-ledger.ts";
import { TRANSCRIPT_EXPORTS_MAX_BYTES } from "../../src/runtime/transcript-export-lifetime.ts";
import { writeChildStateSidecar } from "../../src/session/child-state-sidecar.ts";
import { registerSubagentStatusTool } from "../../src/tools/subagent-status-tool.ts";
import { TRANSCRIPT_READING_GUIDE, transcriptView } from "../../src/tools/subagent-transcript-export.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import {
	childStateFixture,
	OBSERVATION_T0,
	ObservationSession,
	textBlock,
	thinkingBlock,
	toolCallBlock,
} from "../support/observation-sessions.ts";

let savedRoot: string | undefined;

function observer() {
	savedRoot = process.env.PI_SUBAGENT_CACHE_DIR;
	const storage = createTestDir();
	process.env.PI_SUBAGENT_CACHE_DIR = storage;
	const project = join(createTestDir(), "app");
	mkdirSync(join(project, ".git"), { recursive: true });
	const sessionManager = SessionManager.inMemory();
	const ctx = toolContext({ hasUI: false, cwd: project, sessionManager });
	const exportsDir = join(storage, "projects", "app", "transcript-exports", sessionManager.getSessionId());

	return { ctx, exportsDir };
}

function runningChild(id: string, name: string, overrides: Partial<RunningSubagent> = {}) {
	const running: RunningSubagent = {
		id,
		name,
		task: `Task for ${name}`,
		agent: "scout",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: OBSERVATION_T0 - 60_000,
		sessionFile: join(createTestDir(), `${name}.jsonl`),
		...overrides,
	};

	setRunningSubagentForTest(running);

	return running;
}

function registered() {
	const recorder = new ExtensionRecorder();
	registerSubagentStatusTool(recorder.api, () => true, {});
	recorder.emit({ type: "input", text: "next task", source: "interactive" }, extensionContext());

	return recorder;
}

async function exportCall(recorder: ExtensionRecorder, ctx: ReturnType<typeof toolContext>, who = "auth-scout") {
	const tool = recorder.tools.get("subagent_status");

	if (!tool) throw new Error("subagent_status was not registered");
	const result = await tool.execute("call-transcript", { who, export: true }, undefined, undefined, ctx);
	const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");

	return { result, text };
}

function failedChild() {
	const child = runningChild("a1b2", "auth-scout");
	const session = new ObservationSession();
	session.system();
	session.user("Run the tests.");
	session.assistant([thinkingBlock("PRIVATE THOUGHT"), toolCallBlock("call-t", "bash", { command: "npm test" })]);
	session.toolResult("call-t", "bash", `FAIL ${"x".repeat(9000)} 3 failures`, true);
	session.assistant([textBlock("The tests fail.")]);
	session.write(child.sessionFile);
	writeChildStateSidecar(child.sessionFile, childStateFixture());

	return child;
}

function exportPathIn(text: string) {
	const match = /transcript exported to (\S+)$/m.exec(text);

	if (!match) throw new Error(`no export path in: ${text}`);

	return match[1];
}

void describe("subagent_status transcript level", () => {
	afterEach(() => {
		resetSubagentStateForTest();

		if (savedRoot === undefined) delete process.env.PI_SUBAGENT_CACHE_DIR;
		else process.env.PI_SUBAGENT_CACHE_DIR = savedRoot;
	});

	void it("exports a running child's transcript and returns its path and the reading guide's path", async () => {
		const { ctx, exportsDir } = observer();
		failedChild();

		const { result, text } = await exportCall(registered(), ctx);
		const path = exportPathIn(text);

		assert.equal(result.isError, undefined);
		assert.match(text, /^Observation data from the pi-subagents runtime at /);
		assert.equal(join(path, ".."), exportsDir, "filed under the observer's session in the artifact storage root");
		assert.match(
			text,
			/^4 records, [\d.]+ KB, JSON lines: .* tool results over 4 KiB keep their head and tail around a marker \(1 cut\)\.$/m,
		);
		assert.ok(text.includes(`Reading guide: ${TRANSCRIPT_READING_GUIDE}. `), text);
		assert.match(text, /give the path and one question to a reader subagent/);
		assert.match(text, /^The file is removed when this session ends, or after 24 hours\.$/m);
		const exported = readFileSync(path, "utf8");
		assert.match(exported, /^\{"kind":"export"/);
		assert.match(
			exported,
			/^\{[^\n]*"child":\{"id":"a1b2","name":"auth-scout","agent":"scout"\},"sessionFile"/,
			"the header names the child, not its whole running record",
		);
		assert.doesNotMatch(exported, /PRIVATE THOUGHT|SYSTEM PROMPT TEXT/);
		assert.match(exported, /"kind":"tool_result".*"error":true.*"capped":true/);
	});

	void it("ships the reading guide through the package's skills entry, and Pi keeps it out of system prompts", async () => {
		const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
		const agentDir = createTestDir();

		const packages = new DefaultPackageManager({
			cwd: packageRoot,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
		});

		const resolved = await packages.resolveExtensionSources([packageRoot], { temporary: true });

		assert.deepEqual(
			resolved.skills.map((skill) => [skill.path, skill.enabled]),
			[[TRANSCRIPT_READING_GUIDE, true]],
		);

		const { skills } = loadSkills({
			cwd: packageRoot,
			agentDir,
			skillPaths: [TRANSCRIPT_READING_GUIDE],
			includeDefaults: false,
		});

		assert.deepEqual(
			skills.map((skill) => [skill.name, skill.disableModelInvocation]),
			[["pi-subagents-transcript-reading", true]],
		);
		assert.equal(formatSkillsForPrompt(skills), "", "a manual-only skill is listed in no system prompt");
	});

	void it("writes a new file on every export", async () => {
		const { ctx } = observer();
		failedChild();
		const recorder = registered();

		const first = exportPathIn((await exportCall(recorder, ctx)).text);
		const second = exportPathIn((await exportCall(recorder, ctx)).text);
		const third = await exportCall(recorder, ctx);

		assert.notEqual(first, second);
		assert.deepEqual([existsSync(first), existsSync(second)], [true, true]);
		assert.equal(third.result.isError, undefined, "an export is not an unchanged poll");
	});

	void it("writes no export file once the call was aborted (F14)", async () => {
		const { ctx, exportsDir } = observer();
		const child = failedChild();
		const abort = new AbortController();
		abort.abort();
		const observing = { cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() };
		const view = await transcriptView(child, observing, Date.now(), abort.signal);

		assert.match(view.body, /not exported: the call was cancelled/);
		assert.equal(existsSync(exportsDir) && readdirSync(exportsDir).length > 0, false, "no export file");
	});

	void it("refuses an export larger than the project's export bound and keeps no file of it", async () => {
		const { ctx, exportsDir } = observer();
		const child = runningChild("b1", "big-scout");
		const session = new ObservationSession();
		session.user("u".repeat(TRANSCRIPT_EXPORTS_MAX_BYTES));
		session.write(child.sessionFile);
		writeChildStateSidecar(child.sessionFile, childStateFixture());

		const { result, text } = await exportCall(registered(), ctx, "big-scout");

		assert.equal(result.isError, undefined);
		assert.match(
			text,
			/^big-scout \[b1\] transcript: not exported: the export would take 64\.1 MiB, over the 64 MiB limit on a project's transcript exports\. Use steps, search or open instead\.$/m,
		);
		assert.doesNotMatch(text, /transcript exported to/);
		assert.equal(existsSync(exportsDir) && readdirSync(exportsDir).length > 0, false, "no export file stays");
	});

	void it("has nothing to export for a no-session child or before the first reply", async () => {
		const { ctx, exportsDir } = observer();
		runningChild("n1", "quick-scout", { noSession: true });
		runningChild("w1", "slow-scout");
		const recorder = registered();

		const noSession = await exportCall(recorder, ctx, "quick-scout");
		const notYet = await exportCall(recorder, ctx, "slow-scout");

		assert.match(noSession.text, /quick-scout \[n1\] transcript: not available: this child runs with no-session/);
		assert.match(notYet.text, /slow-scout \[w1\] transcript: no transcript yet/);
		assert.equal(existsSync(exportsDir), false);
	});

	void it("removes the session's exports when it ends, and keeps them across a reload", async () => {
		const { ctx, exportsDir } = observer();
		failedChild();
		const recorder = registered();
		const path = exportPathIn((await exportCall(recorder, ctx)).text);

		recorder.emit({ type: "session_shutdown", reason: "reload" }, ctx);
		assert.equal(existsSync(path), true);

		recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		assert.equal(existsSync(path), false);
		assert.equal(existsSync(exportsDir), false);
	});

	void it("returns only roster lines and exports nothing once the budget is spent", async () => {
		const { ctx, exportsDir } = observer();
		failedChild();
		const recorder = registered();
		chargeObservationBytes(OBSERVATION_RUN_BYTES);

		const { result, text } = await exportCall(recorder, ctx);

		assert.match(text, /Observation cap spent/);
		assert.ok(result.details instanceof Object && "budgetSpent" in result.details);
		assert.equal(existsSync(exportsDir) && readdirSync(exportsDir).length > 0, false);
	});
});
