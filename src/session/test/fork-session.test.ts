import { getLaunchedSubagentResult, waitForSubagent } from "../../child-run/wait-result.ts";
import { type JsonObject, readJsonString } from "../session-json.ts";
import type { SubagentResult } from "../../types.ts";
import {
	afterEach,
	assert,
	createDeferred,
	createSendMessageCollector,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	readSessionEntryObjects,
	SESSION_HEADER,
	writeFileSync,
} from "../../../test/support/index.ts";
import {
	getCompletedSubagentResult,
	resetSubagentState,
	routeDetachedCompletion,
	setRunningSubagent,
} from "../../../test/support/running-subagents.ts";
import { seedChildSession } from "../../../test/support/child-session-records.ts";
import { exitResult } from "../../child-run/watch/run-result.ts";
import { markSubagentBatchBlocking } from "../../child-run/coordinator-turn-stop.ts";

function readFirstText(result: { content: readonly { type: string; text?: string }[] }) {
	const item = result.content[0];

	assert.ok(item?.type === "text" && item.text !== undefined, "tool result should start with a text block");

	return item.text;
}

function say(role: string, text: string) {
	return { type: "message", message: { role, stopReason: "stop", content: [{ type: "text", text }] } };
}

void describe("fork session launch behavior", () => {
	void it("forks only the active parent branch", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");

		const header = {
			...SESSION_HEADER,
			cwd: dir,
			timestamp: "2026-05-08T00:00:00.000Z",
		};

		const root = {
			type: "message",
			id: "root-user",
			parentId: null,
			timestamp: "2026-05-08T00:00:01.000Z",
			message: { role: "user", content: [{ type: "text", text: "root" }] },
		};

		const main = {
			type: "message",
			id: "main-assistant",
			parentId: "root-user",
			timestamp: "2026-05-08T00:00:02.000Z",
			message: { role: "assistant", content: [{ type: "text", text: "main" }] },
		};

		const abandoned = {
			type: "message",
			id: "abandoned-assistant",
			parentId: "root-user",
			timestamp: "2026-05-08T00:00:03.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "abandoned" }],
			},
		};

		writeFileSync(parent, `${[header, root, main, abandoned].map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedChildSession("fork", parent, child, dir, {
			activeLeafId: "main-assistant",
		});

		assert.equal(existsSync(child), true);
		const entries = readSessionEntryObjects(child);
		assert.deepEqual(
			entries.filter((entry) => entry.type === "message").map((entry) => entry.id),
			["root-user", "main-assistant"],
		);
		assert.equal(JSON.stringify(entries).includes("abandoned"), false);
	});

	void it("keeps the inherited fork branch fully walkable when entries are dropped", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");

		const header = {
			...SESSION_HEADER,
			cwd: dir,
			timestamp: "2026-08-07T20:00:00.000Z",
		};

		const entries = [
			header,
			{
				type: "message",
				id: "user-001",
				parentId: null,
				timestamp: "2026-08-07T20:00:01.000Z",
				message: { role: "user", content: [{ type: "text", text: "root" }] },
			},
			{
				type: "message",
				id: "asst-001",
				parentId: "user-001",
				timestamp: "2026-08-07T20:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "subagent_131", name: "subagent", arguments: { agent: "x" } }],
				},
			},
			{
				type: "message",
				id: "asst-002",
				parentId: "asst-001",
				timestamp: "2026-08-07T20:00:03.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "subagent_kill_70", name: "subagent_kill", arguments: { id: "x" } }],
				},
			},
			{
				type: "message",
				id: "tool-001",
				parentId: "asst-002",
				timestamp: "2026-08-07T20:00:04.000Z",
				message: { role: "toolResult", toolCallId: "subagent_kill_70", content: [{ type: "text", text: "ok" }] },
			},
			{
				type: "message",
				id: "asst-003",
				parentId: "tool-001",
				timestamp: "2026-08-07T20:00:05.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "spawning the reviewer now" }],
				},
			},
			{
				type: "message",
				id: "asst-004",
				parentId: "asst-003",
				timestamp: "2026-08-07T20:00:06.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "final answer" },
						{ type: "toolCall", id: "subagent_137", name: "subagent", arguments: { agent: "reviewer" } },
					],
				},
			},
			{
				type: "message",
				id: "asst-005",
				parentId: "asst-004",
				timestamp: "2026-08-07T20:00:07.000Z",
				message: {
					role: "user",
					content: [{ type: "text", text: "delegated child task" }],
				},
			},
			{
				type: "custom_message",
				id: "roster-001",
				parentId: "asst-005",
				timestamp: "2026-08-07T20:00:08.000Z",
				customType: "subagent_roster",
				content: "Sub-agents: bob, alice",
			},
			{
				type: "message",
				id: "asst-006",
				parentId: "roster-001",
				timestamp: "2026-08-07T20:00:09.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "spawning opus" }] },
			},
		];

		writeFileSync(parent, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedChildSession("fork", parent, child, dir, {
			activeLeafId: "asst-006",
		});

		const seeded = readSessionEntryObjects(child);
		const messages = seeded.filter((entry) => entry.type === "message");
		assert.deepEqual(
			messages.map((entry) => entry.id),
			["user-001", "asst-001", "asst-002", "tool-001", "asst-003", "asst-004", "asst-005", "asst-006"],
		);
		assert.equal(JSON.stringify(seeded).includes("subagent_131"), true);
		assert.equal(JSON.stringify(seeded).includes("subagent_137"), true);
		assert.equal(JSON.stringify(seeded).includes("subagent_kill_70"), true);
		assert.equal(JSON.stringify(seeded).includes("roster-001"), false);

		const byId = new Map(messages.map((entry) => [readJsonString(entry.id), entry]));
		const visited: Array<string | undefined> = [];
		let cursor: JsonObject | undefined = messages.at(-1);

		while (cursor) {
			visited.push(readJsonString(cursor.id));
			const parentId = readJsonString(cursor.parentId);
			cursor = parentId ? byId.get(parentId) : undefined;
		}

		assert.deepEqual(visited, [
			"asst-006",
			"asst-005",
			"asst-004",
			"asst-003",
			"tool-001",
			"asst-002",
			"asst-001",
			"user-001",
		]);
	});

	void it("falls back to a header-only child when the parent has no leaf to fork", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");

		const header = {
			...SESSION_HEADER,
			cwd: dir,
			timestamp: "2026-05-08T00:00:00.000Z",
		};

		writeFileSync(parent, `${JSON.stringify(header)}\n`);

		seedChildSession("fork", parent, child, dir);

		assert.equal(existsSync(child), true);
		const entries = readSessionEntryObjects(child);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].type, "session");

		assert.equal(readJsonString(entries[0].parentSession), parent);
	});

	void it("falls back to a header-only child when the forked branch is roster-only", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");

		const header = {
			...SESSION_HEADER,
			cwd: dir,
			timestamp: "2026-05-08T00:00:00.000Z",
		};

		const rosterEntry = {
			type: "custom",
			id: "roster-1",
			parentId: null,
			customType: "subagent_roster",
			data: { content: "roster" },
		};

		writeFileSync(parent, `${[header, rosterEntry].map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedChildSession("fork", parent, child, dir, { activeLeafId: "roster-1" });

		assert.equal(existsSync(child), true);
		const entries = readSessionEntryObjects(child);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].type, "session");
		assert.equal(readJsonString(entries[0].parentSession), parent);
		assert.equal(JSON.stringify(entries).includes("subagent_roster"), false);
	});

	void it("reports only what a fork child said after its launch, never the parent messages it was seeded with", () => {
		const child = join(createTestDir(), "child.jsonl");

		const seeded = [SESSION_HEADER, say("assistant", "old Discord announcement")];
		const run = [say("user", "actual delegated child task"), say("assistant", "new research answer")];
		writeFileSync(child, [...seeded, ...run].map((entry) => JSON.stringify(entry) + "\n").join(""));

		const summaryOf = (launchEntryCount: number) =>
			exitResult(
				{
					id: "fork-child",
					name: "Fork child",
					task: "actual delegated child task",
					mode: "background",
					executionState: "running",
					deliveryState: "detached",
					parentClosePolicy: "terminate",
					startTime: 0,
					sessionFile: child,
					launchEntryCount,
				},
				{
					code: 0,
					record: null,
					childAsked: false,
					withoutReport: () => ({ summary: "no report", summarySource: "runtime" }),
				},
			).summary;

		assert.equal(summaryOf(seeded.length), "new research answer");
		assert.equal(summaryOf(seeded.length + run.length), "no report");
	});
});

void describe("results of launched and awaited children", () => {
	afterEach(() => {
		resetSubagentState();
	});

	void it("returns an awaited result immediately when launched as blocking", async () => {
		const { pi, sent } = createSendMessageCollector();
		const { promise: completionPromise, resolve: resolveCompletion } = createDeferred<SubagentResult>();

		const running = {
			id: "child-blocking-1",
			name: "Blocking child",
			task: "Finish before returning",
			mode: "interactive" as const,
			executionState: "running" as const,
			deliveryState: "detached" as const,
			parentClosePolicy: "terminate" as const,
			blocking: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-blocking-1.jsonl",
			completionPromise,
		};

		setRunningSubagent(running);
		void completionPromise.then((result) => routeDetachedCompletion(pi, running, result));

		const launchedPromise = getLaunchedSubagentResult(running);
		resolveCompletion({
			name: running.name,
			task: running.task,
			summary: "Blocking completion summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 2,
		});

		const launched = await launchedPromise;
		assert.partialDeepStrictEqual(launched.details, {
			status: "completed",
			deliveryState: "awaited",
			summary: "Blocking completion summary",
		});
		assert.match(readFirstText(launched), /Blocking completion summary/);
		assert.equal(sent.length, 0);
		assert.equal(getCompletedSubagentResult(running.id)?.deliveredTo, "wait");
	});

	void it("awaits async siblings when a blocking child gates the batch", async () => {
		const { promise: asyncAPromise, resolve: resolveAsyncA } = createDeferred<SubagentResult>();
		const { promise: asyncBPromise, resolve: resolveAsyncB } = createDeferred<SubagentResult>();
		const { promise: blockingPromise, resolve: resolveBlocking } = createDeferred<SubagentResult>();

		const asyncA = {
			id: "child-mix-async-a",
			name: "Async A",
			task: "Keep running",
			mode: "interactive" as const,
			executionState: "running" as const,
			deliveryState: "detached" as const,
			parentClosePolicy: "terminate" as const,
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mix-async-a.jsonl",
			completionPromise: asyncAPromise,
		};

		const asyncB = {
			id: "child-mix-async-b",
			name: "Async B",
			task: "Keep running",
			mode: "interactive" as const,
			executionState: "running" as const,
			deliveryState: "detached" as const,
			parentClosePolicy: "terminate" as const,
			blocking: false,
			async: true,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mix-async-b.jsonl",
			completionPromise: asyncBPromise,
		};

		const blocking = {
			id: "child-mix-blocking",
			name: "Blocking gate",
			task: "Gate the parent",
			mode: "interactive" as const,
			executionState: "running" as const,
			deliveryState: "detached" as const,
			parentClosePolicy: "terminate" as const,
			blocking: true,
			async: false,
			startTime: Date.now(),
			sessionFile: "/tmp/child-mix-blocking.jsonl",
			completionPromise: blockingPromise,
		};

		markSubagentBatchBlocking();

		for (const running of [asyncA, asyncB, blocking]) {
			setRunningSubagent(running);
		}

		const launchedPromises = [asyncA, blocking, asyncB].map((running) => getLaunchedSubagentResult(running));

		resolveAsyncA({
			name: asyncA.name,
			task: asyncA.task,
			summary: "Async A summary",
			sessionFile: asyncA.sessionFile,
			exitCode: 0,
			elapsed: 2,
		});
		resolveBlocking({
			name: blocking.name,
			task: blocking.task,
			summary: "Blocking gate summary",
			sessionFile: blocking.sessionFile,
			exitCode: 0,
			elapsed: 3,
		});
		resolveAsyncB({
			name: asyncB.name,
			task: asyncB.task,
			summary: "Async B summary",
			sessionFile: asyncB.sessionFile,
			exitCode: 0,
			elapsed: 5,
		});

		const launched = await Promise.all(launchedPromises);
		const expected = [{ name: "Async A", async: true }, { name: "Blocking gate" }, { name: "Async B", async: true }];

		for (const [index, result] of launched.entries()) {
			assert.partialDeepStrictEqual(result.details, {
				...expected[index],
				status: "completed",
				deliveryState: "awaited",
			});
			assert.equal(result.terminate, undefined);
		}

		for (const running of [asyncA, asyncB, blocking]) {
			assert.equal(getCompletedSubagentResult(running.id)?.deliveredTo, "wait");
		}
	});

	void it("waits for one running subagent and suppresses steer delivery", async () => {
		const { pi, sent } = createSendMessageCollector();
		const { promise: completionPromise, resolve: resolveCompletion } = createDeferred<SubagentResult>();

		const running = {
			id: "child-wait-1",
			name: "Awaited child",
			task: "Wait for me",
			mode: "background" as const,
			executionState: "running" as const,
			deliveryState: "detached" as const,
			parentClosePolicy: "terminate" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-1.jsonl",
			completionPromise,
		};

		setRunningSubagent(running);
		void completionPromise.then((result) => routeDetachedCompletion(pi, running, result));

		const waitPromise = waitForSubagent({ id: running.name });
		assert.equal(running.deliveryState, "awaited");

		resolveCompletion({
			name: running.name,
			task: running.task,
			summary: "Waited completion summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 2,
		});

		const waited = await waitPromise;
		assert.partialDeepStrictEqual(waited.details, {
			id: running.id,
			status: "completed",
			deliveryState: "awaited",
			exitCode: 0,
		});
		assert.equal(sent.length, 0);
		assert.equal(getCompletedSubagentResult(running.id)?.deliveredTo, "wait");
		assert.equal(getCompletedSubagentResult(running.id)?.deliveryState, "awaited");
	});

	void it("returns a ping result instead of completion when an awaited child asks for help", async () => {
		const running = {
			id: "child-wait-ping",
			name: "Ping child",
			task: "Need help",
			mode: "interactive" as const,
			executionState: "running" as const,
			deliveryState: "detached" as const,
			parentClosePolicy: "terminate" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-ping.jsonl",
			completionPromise: Promise.resolve({
				name: "Ping child",
				task: "Need help",
				summary: "Need parent help",
				sessionFile: "/tmp/child-wait-ping.jsonl",
				exitCode: 0,
				elapsed: 1,
				ping: { name: "Ping child", message: "Please answer" },
			}),
		};

		setRunningSubagent(running);
		const waited = await waitForSubagent({ id: running.id });
		assert.partialDeepStrictEqual(waited.details, {
			id: running.id,
			status: "pinged",
			deliveryState: "awaited",
			sessionFile: running.sessionFile,
			message: "Please answer",
		});
		assert.equal(getCompletedSubagentResult(running.id), undefined);
	});

	void it("returns cached result when a wait is repeated", async () => {
		const running = {
			id: "child-wait-repeat",
			name: "Repeated wait child",
			task: "Wait twice",
			mode: "background" as const,
			executionState: "running" as const,
			deliveryState: "detached" as const,
			parentClosePolicy: "terminate" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/child-wait-repeat.jsonl",
			completionPromise: Promise.resolve({
				name: "Repeated wait child",
				task: "Wait twice",
				summary: "Done",
				sessionFile: "/tmp/child-wait-repeat.jsonl",
				exitCode: 0,
				elapsed: 1,
			}),
		};

		setRunningSubagent(running);
		const first = await waitForSubagent({ id: running.name });
		const second = await waitForSubagent({ id: running.name });
		assert.partialDeepStrictEqual(first.details, { status: "completed" });
		assert.partialDeepStrictEqual(second.details, { status: "completed", id: running.id });
	});
});
