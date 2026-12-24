import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createWorktreeChild } from "../worktree-child.ts";
import { installWorktreeChild, WORKTREE_NOTE_SECTION } from "../worktree-child-hooks.ts";
import { createCommittedRepository, isolateGitForSuite } from "../../../../test/support/git-repository.ts";
import { assert, createTestDir, join } from "../../../../test/support/index.ts";
import { extensionContext } from "../../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { subagentDoneExtension } from "../../../../test/support/project.ts";
import { startWorktreeChild } from "../../../../test/support/worktree-child.ts";
import {
	beforeAgentStartEvent,
	legacyBeforeAgentStartEvent,
	sessionStartEvent,
} from "../../../../test/support/extension-events.ts";

function loadChild(env: Record<string, string>) {
	Object.assign(process.env, env);
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	return recorder;
}

async function callTool(
	recorder: ExtensionRecorder,
	toolName: string,
	input: Record<string, string | Record<string, string | string[]>>,
	parentToolCallId?: string,
) {
	const event = parentToolCallId
		? { type: "tool_call" as const, toolCallId: `${parentToolCallId}/1`, parentToolCallId, toolName, input }
		: { type: "tool_call" as const, toolCallId: "call-1", toolName, input };

	const results = await recorder.emitAndCollect(event, extensionContext());

	return results.find((result) => result?.block === true);
}

function ownProcessGroup() {
	const result = spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" });

	return Number(result.stdout.trim());
}

function folderContents(folder: string) {
	const contents = new Map<string, string>();

	for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const file = join(entry.parentPath, entry.name);
		contents.set(file.slice(folder.length + 1), readFileSync(file, "utf8"));
	}

	return contents;
}

void describe("worktree child: no tool-call guard", () => {
	isolateGitForSuite();

	void it("installs no tool_call handler, so a call that names the parent checkout runs", async () => {
		const child = await startWorktreeChild();
		const recorder = loadChild(child.env);

		await recorder.emitAndCollect(sessionStartEvent(), extensionContext());

		assert.equal(recorder.handlers.get("tool_call"), undefined, "no tool_call handler");
		assert.equal(await callTool(recorder, "read", { path: join(child.parent, "src", "app.ts") }), undefined);
		assert.equal(await callTool(recorder, "bash", { command: `cat ${join(child.main, "src", "app.ts")}` }), undefined);
	});

	void it("reports a notice when the launch left a worktree value blank", async () => {
		const child = await startWorktreeChild();
		const recorder = loadChild({ ...child.env, PI_SUBAGENT_WORKTREE_PARENT_ROOT: "" });
		const ctx = extensionContext();

		await recorder.emitAndCollect(sessionStartEvent(), ctx);

		assert.ok(
			ctx.ui.notifications.some(({ message }) => message.includes("PI_SUBAGENT_WORKTREE_PARENT_ROOT")),
			JSON.stringify(ctx.ui.notifications),
		);
	});
});

void describe("worktree child: process identity", () => {
	isolateGitForSuite();

	void it("writes child.json on session_start and again after a reload, changing nothing else in the records folder", async () => {
		const child = await startWorktreeChild();
		const before = folderContents(child.records);
		assert.ok(!before.has("child.json"), "the launch writes no child.json");

		const first = loadChild(child.env);
		await first.emitAndCollect(sessionStartEvent(), extensionContext());
		const identity = { pid: process.pid, pgid: ownProcessGroup() };
		assert.deepEqual(JSON.parse(readFileSync(join(child.records, "child.json"), "utf8")), identity);

		writeFileSync(join(child.records, "child.json"), '{"pid":1,"pgid":1}\n');
		await first.emitAndCollect({ type: "session_shutdown", reason: "reload" }, extensionContext());
		const second = loadChild(child.env);
		await second.emitAndCollect({ type: "session_start", reason: "reload" }, extensionContext());

		const after = folderContents(child.records);
		assert.deepEqual(JSON.parse(after.get("child.json") ?? ""), identity);
		after.delete("child.json");
		assert.deepEqual(after, before, "record.json and the claim are unchanged: nothing is marked stopped");
	});

	void it("reports a failed write as a notice instead of throwing", async () => {
		const child = await startWorktreeChild();
		const missing = join(child.records, "missing");
		const recorder = loadChild({ ...child.env, PI_SUBAGENT_WORKTREE_RECORDS: missing });
		const ctx = extensionContext();

		await recorder.emitAndCollect(sessionStartEvent(), ctx);

		const notice = ctx.ui.notifications.find((entry) => entry.message.includes(missing));
		assert.ok(notice, `a notice names the records folder: ${JSON.stringify(ctx.ui.notifications)}`);
		assert.equal(notice.type, "warning");
	});
});

void describe("worktree child: prompt note", () => {
	isolateGitForSuite();

	void it("names the worktree and parent, lists the unsaved folders, and states the branch rule", async () => {
		const child = await startWorktreeChild();
		const recorder = loadChild(child.env);
		const event = beforeAgentStartEvent("Base prompt.");

		await recorder.emitAndCollect(event, extensionContext());

		const note = event.systemPromptOptions.sections[WORKTREE_NOTE_SECTION] ?? "";
		assert.ok(note.includes(child.worktree), note);
		assert.ok(note.includes(child.parent), note);
		assert.ok(note.includes(join(child.worktree, "vendor", "lib")), `the nested repository folder is listed: ${note}`);
		assert.ok(note.includes(child.branch), note);
		assert.match(note, /do not create, switch, or push branches/i);
		assert.doesNotMatch(note, /blocked/i);
		assert.match(note, /commit/i);
	});

	void it("has no unsaved-folder line when the worktree holds no gitlink", async () => {
		const outer = realpathSync(createTestDir());
		const worktree = createCommittedRepository(join(outer, "worktree"), { "a.txt": "a\n" });

		const worktreeChild = createWorktreeChild({
			PI_SUBAGENT_WORKTREE_ROOT: join(outer, "worktrees"),
			PI_SUBAGENT_WORKTREE_PATH: worktree,
			PI_SUBAGENT_WORKTREE_PARENT_ROOT: join(outer, "parent"),
			PI_SUBAGENT_WORKTREE_RECORDS: join(outer, "records"),
			PI_SUBAGENT_WORKTREE_BRANCH: "pi-subagents/writer/0123456789ab",
		});

		const note = await worktreeChild.promptNote();
		assert.ok(note.includes("pi-subagents/writer/0123456789ab"), note);
		assert.doesNotMatch(note, /never saved/);
	});

	void it("says so when the unsaved folders cannot be listed", async () => {
		const outer = realpathSync(createTestDir());

		const worktreeChild = createWorktreeChild({
			PI_SUBAGENT_WORKTREE_ROOT: join(outer, "worktrees"),
			PI_SUBAGENT_WORKTREE_PATH: outer,
			PI_SUBAGENT_WORKTREE_PARENT_ROOT: join(outer, "parent"),
			PI_SUBAGENT_WORKTREE_RECORDS: join(outer, "records"),
			PI_SUBAGENT_WORKTREE_BRANCH: "pi-subagents/writer/0123456789ab",
		});

		assert.match(await worktreeChild.promptNote(), /never saved could not be listed \(git ls-tree/);
	});

	void it("joins the note to the returned prompt on Pi without structured prompt options", async () => {
		const child = await startWorktreeChild();
		const recorder = loadChild(child.env);

		const results = await recorder.emitAndCollect(legacyBeforeAgentStartEvent("Base prompt."), extensionContext());

		const prompts = results.flatMap((result) => (result?.systemPrompt ? [result.systemPrompt] : []));
		assert.ok(
			prompts.some((prompt) => prompt.startsWith("Base prompt.") && prompt.includes(child.worktree)),
			JSON.stringify(prompts),
		);
	});
});

void describe("worktree child: children without a worktree", () => {
	void it("installs nothing and never loads the worktree module when the worktree path is blank", () => {
		const recorder = new ExtensionRecorder();
		let loads = 0;

		const installed = installWorktreeChild(
			recorder.api,
			{ PI_SUBAGENT_WORKTREE_PATH: "", PI_SUBAGENT_WORKTREE_ROOT: "/worktrees" },
			() => {
				loads += 1;

				return import("../worktree-child.ts");
			},
		);

		assert.equal(installed, false);
		assert.equal(loads, 0, "the dynamic import boundary is never crossed");
		assert.equal(recorder.handlers.size, 0, "no handler is installed");
	});

	void it("loads the worktree module only on the first event of a worktree child", async () => {
		const child = await startWorktreeChild();
		const recorder = new ExtensionRecorder();
		let loads = 0;

		installWorktreeChild(recorder.api, child.env, () => {
			loads += 1;

			return import("../worktree-child.ts");
		});
		assert.equal(loads, 0, "installing does not load the module");

		await recorder.emitAndCollect(sessionStartEvent(), extensionContext());
		await recorder.emitAndCollect(beforeAgentStartEvent("Base prompt."), extensionContext());
		assert.equal(loads, 1, "the module loads once");
	});

	void it("adds no note to the child extension", async () => {
		const recorder = loadChild({ PI_SUBAGENT_WORKTREE_PATH: "", PI_SUBAGENT_WORKTREE_ROOT: "/worktrees" });
		const event = beforeAgentStartEvent("Base prompt.");

		await recorder.emitAndCollect(event, extensionContext());

		assert.equal(event.systemPromptOptions.sections[WORKTREE_NOTE_SECTION], undefined);
	});
});
