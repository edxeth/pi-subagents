import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { createWorktreeChild, PROTECTED_ROOTS_REFRESH_MS } from "../../src/tools/worktree-child.ts";
import { installWorktreeChild, WORKTREE_NOTE_SECTION } from "../../src/tools/worktree-child-hooks.ts";
import { createCommittedRepository, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createDeferred, createTestDir, type Deferred, join } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { subagentDoneExtension } from "../support/project.ts";
import { startWorktreeChild } from "../support/worktree-child.ts";
import { listProtectedRoots } from "../../src/worktree/paths.ts";
import { beforeAgentStartEvent, legacyBeforeAgentStartEvent, sessionStartEvent } from "./extension-events.ts";

/**
 * The child side of a worktree child: the prompt note, the `tool_call`
 * guard, and `child.json`. Expected results come from README "The guard" and
 * the env contract of src/launch/worktree-launch.ts. Real Git builds every
 * checkout; a real `ps` gives the process group.
 */

/** The real child extension, loaded with `env` as the launch would set it. */
function loadChild(env: Record<string, string>): ExtensionRecorder {
	Object.assign(process.env, env);
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	return recorder;
}

/** Run one `tool_call` through every handler and return the block, if any handler blocked. */
async function callTool(
	recorder: ExtensionRecorder,
	toolName: string,
	input: Record<string, string | Record<string, string | string[]>>,
	parentToolCallId?: string,
): Promise<ToolCallEventResult | undefined> {
	const event = parentToolCallId
		? { type: "tool_call" as const, toolCallId: `${parentToolCallId}/1`, parentToolCallId, toolName, input }
		: { type: "tool_call" as const, toolCallId: "call-1", toolName, input };

	const results = await recorder.emitAndCollect(event, extensionContext());

	return results.find((result) => result?.block === true);
}

function assertBlocked(result: ToolCallEventResult | undefined, path: string, equivalent: string): void {
	assert.equal(result?.block, true, `expected a block for ${path}`);
	assert.ok(result?.reason?.includes(path), `the reason names ${path}: ${result?.reason}`);
	assert.ok(result?.reason?.includes(equivalent), `the reason names ${equivalent}: ${result?.reason}`);
}

/** This process's group, read with the same `ps` call Linux and macOS both answer. */
function ownProcessGroup(): number {
	const result = spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" });

	return Number(result.stdout.trim());
}

/** Every file below `folder` with its content, as relative path -> text. */
function folderContents(folder: string): Map<string, string> {
	const contents = new Map<string, string>();

	for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const file = join(entry.parentPath, entry.name);
		contents.set(file.slice(folder.length + 1), readFileSync(file, "utf8"));
	}

	return contents;
}

void describe("worktree child: guard through the child extension", () => {
	isolateGitForSuite();

	void it("allows work in the worktree and blocks the parent checkout, its main checkout, and MCP inputs", async () => {
		const child = await startWorktreeChild();
		const recorder = loadChild(child.env);
		const parentFile = join(child.parent, "src", "app.ts");
		const ownFile = join(child.worktree, "src", "app.ts");

		assert.equal(
			await callTool(recorder, "write", { path: join(child.worktree, "notes.md"), content: `see ${parentFile}` }),
			undefined,
			"a write inside the worktree that quotes a parent path is allowed",
		);

		assertBlocked(await callTool(recorder, "write", { path: parentFile, content: "x" }), parentFile, ownFile);

		assert.equal(
			await callTool(recorder, "codemode", { code: `await tools.edit({ path: "${parentFile}" })` }),
			undefined,
			"the codemode script text is not checked",
		);
		assertBlocked(
			await callTool(recorder, "edit", { path: parentFile, oldText: "base", newText: "edit" }, "codemode-1"),
			parentFile,
			ownFile,
		);

		const mainFile = join(child.main, "src", "app.ts");
		assertBlocked(await callTool(recorder, "bash", { command: `cat ${mainFile}` }), mainFile, ownFile);
		// ADR 0007: a background command is checked like bash's, not exempt like the other pi-subagents tools.
		assertBlocked(
			await callTool(recorder, "background_command", { action: "start", command: `cat ${mainFile}` }),
			mainFile,
			ownFile,
		);
		assert.equal(
			await callTool(recorder, "background_command", { action: "start", command: `cat ${ownFile}` }),
			undefined,
			"a background command inside the worktree is allowed",
		);

		assertBlocked(
			await callTool(recorder, "mcp__docs__index", { options: { paths: ["README.md", parentFile] } }),
			parentFile,
			ownFile,
		);

		const sibling = join(child.root, "repo-x", "fedcba987654", "a.txt");
		const siblingBlock = await callTool(recorder, "read", { path: sibling });
		assert.equal(siblingBlock?.block, true, "another child's worktree under the root is blocked");
	});

	void it("never blocks pi-subagents' own tools", async () => {
		const child = await startWorktreeChild();
		const recorder = loadChild(child.env);
		const parentFile = join(child.parent, "src", "app.ts");

		// Named here, not read from the production list: a tool that drops out of that list must fail this test.
		const ownTools = [
			"subagent",
			"subagent_done",
			"subagent_kill",
			"subagent_message",
			"subagent_resume",
			"subagent_status",
			"subagent_wait_answer",
		];

		const results = await Promise.all(
			ownTools.map(async (toolName) => ({
				toolName,
				result: await callTool(recorder, toolName, { task: `Edit ${parentFile}`, message: parentFile }),
			})),
		);

		assert.deepEqual(
			results.filter(({ result }) => result !== undefined),
			[],
			"no pi-subagents tool is blocked",
		);
	});

	void it("blocks every call but pi-subagents' own when the protected checkouts cannot be listed", async () => {
		const outer = realpathSync(createTestDir());

		const recorder = loadChild({
			PI_SUBAGENT_WORKTREE_ROOT: join(outer, "worktrees"),
			PI_SUBAGENT_WORKTREE_PATH: join(outer, "not-a-checkout"),
			PI_SUBAGENT_WORKTREE_PARENT_ROOT: join(outer, "parent"),
			PI_SUBAGENT_WORKTREE_RECORDS: join(outer, "records"),
			PI_SUBAGENT_WORKTREE_BRANCH: "pi-subagents/writer/0123456789ab",
		});

		const blocked = await callTool(recorder, "read", { path: join(outer, "file.txt") });
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /worktree guard/);
		assert.equal(await callTool(recorder, "subagent_done", {}), undefined, "the child can still finish");
	});
});

void describe("worktree child: protected roots refresh", () => {
	isolateGitForSuite();

	void it("lists the checkouts again once the refresh interval has passed", async () => {
		const child = await startWorktreeChild();
		let now = 1_000_000;
		const worktreeChild = createWorktreeChild(child.env, { now: () => now });
		const later = join(child.outer, "later-checkout");
		const laterFile = join(later, "a.txt");

		assert.equal(await worktreeChild.checkToolCall("read", { path: laterFile }), undefined, "not a checkout yet");
		gitOut(child.main, ["worktree", "add", "--quiet", "--detach", later]);

		now += PROTECTED_ROOTS_REFRESH_MS;
		assert.equal(
			await worktreeChild.checkToolCall("read", { path: laterFile }),
			undefined,
			"the listing is reused within the interval",
		);

		now += 1;
		const block = await worktreeChild.checkToolCall("read", { path: laterFile });
		assert.equal(block?.block, true, "a checkout added while the child runs is protected after the interval");
	});

	void it("keeps the last listing when a refresh fails, and lists again on the next check", async () => {
		const child = await startWorktreeChild();
		let now = 1_000_000;
		const worktreeChild = createWorktreeChild(child.env, { now: () => now });
		const parentFile = join(child.parent, "src", "app.ts");
		const later = join(child.outer, "later-checkout");
		const laterFile = join(later, "a.txt");

		assert.equal((await worktreeChild.checkToolCall("read", { path: parentFile }))?.block, true);
		gitOut(child.main, ["worktree", "add", "--quiet", "--detach", later]);

		// No git on PATH: the refresh fails (test/support/env.ts restores PATH after the test).
		const path = process.env.PATH;
		process.env.PATH = "";
		now += PROTECTED_ROOTS_REFRESH_MS + 1;
		const stale = await worktreeChild.checkToolCall("read", { path: parentFile });
		process.env.PATH = path;

		assert.equal(stale?.block, true, "the roots of the last listing stay protected");
		assert.equal((await worktreeChild.checkToolCall("read", { path: laterFile }))?.block, true, "listed again");
	});
});

/** A promise and whether it has settled, tracked from the call on. */
interface TrackedPromise<T> {
	promise: Promise<T>;
	settled(): boolean;
}

function track<T>(promise: Promise<T>): TrackedPromise<T> {
	let done = false;

	void Promise.allSettled([promise]).then(() => {
		done = true;

		return done;
	});

	return { promise, settled: () => done };
}

/** Let every queued promise job and I/O callback run. */
async function drain(): Promise<void> {
	for (let round = 0; round < 5; round += 1) {
		// oxlint-disable-next-line no-await-in-loop -- each round waits for the previous one's callbacks
		await new Promise((resolve) => setImmediate(resolve));
	}
}

void describe("worktree child: overlapping calls", () => {
	isolateGitForSuite();

	void it("holds non-exempt calls while the module loads, loads it once, and never holds pi-subagents' tools", async () => {
		const child = await startWorktreeChild();
		const recorder = new ExtensionRecorder();
		const module = createDeferred<typeof import("../../src/tools/worktree-child.ts")>();
		let loads = 0;

		installWorktreeChild(recorder.api, child.env, () => {
			loads += 1;

			return module.promise;
		});

		const parentFile = join(child.parent, "src", "app.ts");
		const write = track(callTool(recorder, "write", { path: parentFile, content: "x" }));
		const bash = track(callTool(recorder, "bash", { command: `cat ${join(child.main, "src", "app.ts")}` }));
		await drain();

		assert.equal(write.settled(), false, "a write waits for the guard");
		assert.equal(bash.settled(), false, "a bash call waits for the guard");
		assert.equal(loads, 1, "both calls share one load");

		assert.equal(await callTool(recorder, "subagent_done", {}), undefined, "an exempt call does not wait");
		assert.equal(write.settled(), false, "the exempt call did not release the held calls");

		module.resolve(await import("../../src/tools/worktree-child.ts"));

		assert.equal((await write.promise)?.block, true);
		assert.equal((await bash.promise)?.block, true);
		assert.equal(loads, 1);
	});

	void it("serves overlapping checks after the interval from one listing, and keeps the roots when it fails", async () => {
		const child = await startWorktreeChild();
		let now = 1_000_000;
		let listings = 0;
		let hold: Deferred<void> | undefined;
		let failure: Error | undefined;

		const worktreeChild = createWorktreeChild(child.env, {
			now: () => now,
			listCheckouts: async (worktreePath) => {
				listings += 1;
				await hold?.promise;

				if (failure) throw failure;

				return listProtectedRoots(worktreePath);
			},
		});

		const parentRead = { path: join(child.parent, "src", "app.ts") };
		assert.equal((await worktreeChild.checkToolCall("read", parentRead))?.block, true);
		assert.equal(listings, 1);

		// Expired window, a listing held open, two checks arriving during it.
		now += PROTECTED_ROOTS_REFRESH_MS + 1;
		hold = createDeferred<void>();
		const first = track(worktreeChild.checkToolCall("read", parentRead));
		const second = track(worktreeChild.checkToolCall("edit", parentRead));
		await drain();

		assert.equal(listings, 2, "one new listing for both checks");
		assert.equal(first.settled() || second.settled(), false, "both checks wait for the listing");
		hold.resolve();
		assert.equal((await first.promise)?.block, true);
		assert.equal((await second.promise)?.block, true);
		assert.equal(listings, 2);

		// Expired again, and this listing fails: both overlapping checks keep the last roots.
		now += PROTECTED_ROOTS_REFRESH_MS + 1;
		hold = createDeferred<void>();
		failure = new Error("git worktree list failed");
		const third = track(worktreeChild.checkToolCall("read", parentRead));
		const fourth = track(worktreeChild.checkToolCall("write", parentRead));
		await drain();
		hold.resolve();

		assert.equal((await third.promise)?.block, true, "the previous roots stay protected");
		assert.equal((await fourth.promise)?.block, true, "the previous roots stay protected");
		assert.equal(listings, 3, "one failed listing for both checks");
	});
});

void describe("worktree child: tool inputs and launch values", () => {
	isolateGitForSuite();

	void it("checks a nested call whose input holds undefined values, which JSON drops", async () => {
		const child = await startWorktreeChild();
		const worktreeChild = createWorktreeChild(child.env);
		const parentFile = join(child.parent, "src", "app.ts");

		const ownRead = await worktreeChild.checkToolCall("read", {
			path: join(child.worktree, "a.txt"),
			offset: undefined,
		});

		assert.equal(ownRead, undefined);

		const parentRead = await worktreeChild.checkToolCall("read", { path: parentFile, offset: undefined });
		assert.equal(parentRead?.block, true);
	});

	void it("blocks tool calls and reports a notice when the launch left a worktree value blank", async () => {
		const child = await startWorktreeChild();
		const recorder = loadChild({ ...child.env, PI_SUBAGENT_WORKTREE_PARENT_ROOT: "" });
		const ctx = extensionContext();

		await recorder.emitAndCollect(sessionStartEvent(), ctx);
		const blocked = await callTool(recorder, "read", { path: join(child.worktree, "a.txt") });

		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /PI_SUBAGENT_WORKTREE_PARENT_ROOT/);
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

		// A stale identity proves the reload overwrites it.
		writeFileSync(join(child.records, "child.json"), '{"pid":1,"pgid":1}\n');
		// Pi's reload: session_shutdown on the old runtime, then session_start on a new one, in this process.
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

				return import("../../src/tools/worktree-child.ts");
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

			return import("../../src/tools/worktree-child.ts");
		});
		assert.equal(loads, 0, "installing does not load the module");

		await recorder.emitAndCollect(beforeAgentStartEvent("Base prompt."), extensionContext());
		await callTool(recorder, "read", { path: join(child.worktree, "a.txt") });
		assert.equal(loads, 1, "the module loads once");
	});

	void it("adds no note and no guard to the child extension", async () => {
		const recorder = loadChild({ PI_SUBAGENT_WORKTREE_PATH: "", PI_SUBAGENT_WORKTREE_ROOT: "/worktrees" });
		const event = beforeAgentStartEvent("Base prompt.");

		await recorder.emitAndCollect(event, extensionContext());

		assert.equal(event.systemPromptOptions.sections[WORKTREE_NOTE_SECTION], undefined);
		assert.equal(recorder.handlers.get("tool_call"), undefined, "no tool_call handler");
		assert.equal(await callTool(recorder, "write", { path: "/anywhere/file.txt", content: "x" }), undefined);
	});
});
