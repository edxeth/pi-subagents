import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { installRunUsageReport } from "../run-usage-report.ts";
import { PI_SUBAGENT_RUN_USAGE_FILE } from "../../launch-contract/child-launch-env.ts";
import {
	afterEach,
	assert,
	beforeEach,
	createTestDir,
	describe,
	it,
	rmSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { sessionShutdownEvent, sessionStartEvent, turnEndEvent } from "../../../test/support/extension-events.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

const dirs: string[] = [];

function usage(input: number, total: number) {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
	};
}

function reply(model: string, input: number, total: number) {
	return {
		role: "assistant",
		provider: "anthropic",
		api: "anthropic-messages",
		model,
		content: [{ type: "text", text: "the child's private answer" }],
		usage: usage(input, total),
		stopReason: "stop",
		timestamp: Date.now(),
	} satisfies AssistantMessage;
}

function childDir() {
	const dir = createTestDir();
	dirs.push(dir);

	return dir;
}

function reportFileOf(sessionFile: string) {
	return `${sessionFile}.run-usage-launch`;
}

function childEnv(sessionFile: string) {
	return { PI_SUBAGENT_SESSION: sessionFile, [PI_SUBAGENT_RUN_USAGE_FILE]: reportFileOf(sessionFile) };
}

function startChild(sessionFile: string, sessionManager: SessionManager, env = childEnv(sessionFile)) {
	const pi = new ExtensionRecorder();
	installRunUsageReport(pi, env);
	const ctx = extensionContext({ sessionManager });
	pi.emit(sessionStartEvent(), ctx);

	return { pi, ctx };
}

function endTurn(child: ReturnType<typeof startChild>, sessionManager: SessionManager, message: AssistantMessage) {
	sessionManager.appendMessage(message);
	child.pi.emit(turnEndEvent(message), child.ctx);
}

function reported(sessionFile: string) {
	return JSON.parse(readFileSync(reportFileOf(sessionFile), "utf8"));
}

function inputsByModel(sessionFile: string) {
	return reported(sessionFile).records.map((record: { model: string; usage: { input: number } }) => [
		record.model,
		record.usage.input,
	]);
}

void describe("a child's report of its own run's usage", () => {
	beforeEach(() => {
		resetRuntimeSlots("runUsageReport");
	});

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("reports an in-memory session's run as numbers per provider and model, without its text", () => {
		const dir = childDir();
		const sessionFile = join(dir, "child.jsonl");
		const sessionManager = SessionManager.inMemory(dir);
		const child = startChild(sessionFile, sessionManager);

		endTurn(child, sessionManager, reply("m1", 10, 0.5));
		endTurn(child, sessionManager, reply("m2", 5, 0.25));
		sessionManager.appendUsage("subagent", "openai", "m3", usage(7, 0.125), "grandchild");
		child.pi.emit(sessionShutdownEvent(), child.ctx);

		assert.equal(existsSync(sessionFile), false, "the child keeps no session file");
		assert.deepEqual(inputsByModel(sessionFile), [
			["m1", 10],
			["m2", 5],
			["m3", 7],
		]);
		const text = readFileSync(reportFileOf(sessionFile), "utf8");
		assert.doesNotMatch(text, /private answer/);
		assert.deepEqual(Object.keys(reported(sessionFile)).toSorted(), ["records"]);
		assert.deepEqual(Object.keys(reported(sessionFile).records[0]).toSorted(), ["model", "provider", "usage"]);
	});

	void it("reports only the new run of a resumed version-2 session that holds a torn line", () => {
		const dir = childDir();
		const sessionFile = join(dir, "child.jsonl");
		const header = { type: "session", version: 2, id: "older", timestamp: new Date().toISOString(), cwd: dir };

		const earlier = {
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: reply("m1", 100, 4),
		};

		writeFileSync(sessionFile, `${JSON.stringify(header)}\n{"torn":\n${JSON.stringify(earlier)}\n`);

		const sessionManager = SessionManager.open(sessionFile, dir, dir);
		const child = startChild(sessionFile, sessionManager);
		endTurn(child, sessionManager, reply("m1", 12, 0.13));

		assert.deepEqual(inputsByModel(sessionFile), [["m1", 12]]);
	});

	void it("keeps its count across /reload, so a reloaded extension neither recounts nor drops the run", () => {
		const dir = childDir();
		const sessionFile = join(dir, "child.jsonl");
		const sessionManager = SessionManager.inMemory(dir);
		const before = startChild(sessionFile, sessionManager);
		endTurn(before, sessionManager, reply("m1", 10, 0.5));
		before.pi.emit({ type: "session_shutdown", reason: "reload" }, before.ctx);

		const reloaded = new ExtensionRecorder();
		installRunUsageReport(reloaded, childEnv(sessionFile));
		reloaded.emit({ type: "session_start", reason: "reload" }, before.ctx);
		const after = { pi: reloaded, ctx: before.ctx };
		endTurn(after, sessionManager, reply("m1", 3, 0.25));

		assert.deepEqual(inputsByModel(sessionFile), [["m1", 13]]);
	});

	void it("writes no report when its parent named no report file, as an older parent does", () => {
		const dir = childDir();
		const sessionFile = join(dir, "child.jsonl");
		const sessionManager = SessionManager.inMemory(dir);

		const child = startChild(sessionFile, sessionManager, {
			PI_SUBAGENT_SESSION: sessionFile,
			[PI_SUBAGENT_RUN_USAGE_FILE]: "",
		});

		endTurn(child, sessionManager, reply("m1", 10, 0.5));
		child.pi.emit(sessionShutdownEvent(), child.ctx);

		assert.deepEqual(readdirSync(dir), []);
	});

	void it("writes no report for a verifier candidate, whose run its parent never collects", () => {
		const dir = childDir();
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(`${sessionFile}.vf-attempt`, "{}");
		const sessionManager = SessionManager.inMemory(dir);
		const child = startChild(sessionFile, sessionManager);

		endTurn(child, sessionManager, reply("m1", 10, 0.5));
		child.pi.emit(sessionShutdownEvent(), child.ctx);

		assert.equal(existsSync(reportFileOf(sessionFile)), false);
	});
});
