import { type JsonObject, readJsonString } from "../session-json.ts";
import type { SubagentResult } from "../../types.ts";
import {
	ASSISTANT_MSG,
	afterEach,
	assert,
	createDeferred,
	createForkSessionFileForTest,
	createSendMessageCollector,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	readSessionEntryObjects,
	MODEL_CHANGE,
	SESSION_HEADER,
	USER_MSG,
	writeFileSync,
} from "../../../test/support/index.ts";
import {
	findLastSubagentOutputWithSource,
	getCompletedSubagentResultForTest,
	getLaunchedSubagentResultForTest,
	getStartedSubagentDetailsForTest,
	getTerminalAssistantSummaryAfterLaunchForTest,
	getTerminalAssistantSummaryForTest,
	isMissingOptionalDependencyForTest,
	markSubagentBatchBlockingForTest,
	renderSubagentWidgetForTest,
	resetSubagentStateForTest,
	routeDetachedSubagentCompletionForTest,
	seedSubagentSessionFileForTest,
	setRunningSubagentForTest,
	waitForSubagentForTest,
} from "../../../test/support/project.ts";

function readFirstText(result: { content: readonly { type: string; text?: string }[] }): string {
	const item = result.content[0];

	assert.ok(item?.type === "text" && item.text !== undefined, "tool result should start with a text block");

	return item.text;
}

void describe("fork session launch behavior", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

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

		seedSubagentSessionFileForTest("fork", parent, child, dir, {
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

	void it("does not treat fork seed assistant messages as child completion output", () => {
		const oldSummary = "old Discord announcement";
		const newSummary = "new research answer";

		const seededEntries = [
			{ type: "session" },
			{
				type: "message",
				message: {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: oldSummary }],
				},
			},
			{
				type: "message",
				message: {
					role: "user",
					content: [{ type: "text", text: "actual delegated child task" }],
				},
			},
			{
				type: "message",
				message: {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: newSummary }],
				},
			},
		];

		assert.equal(getTerminalAssistantSummaryAfterLaunchForTest(seededEntries, 2), newSummary);
		assert.equal(findLastSubagentOutputWithSource(seededEntries.slice(2))?.summary, newSummary);
		assert.equal(getTerminalAssistantSummaryAfterLaunchForTest(seededEntries, seededEntries.length), null);
		assert.equal(getTerminalAssistantSummaryForTest(seededEntries.slice(0, 2)), oldSummary);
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

		seedSubagentSessionFileForTest("fork", parent, child, dir, {
			activeLeafId: "asst-006",
		});

		const seeded = readSessionEntryObjects(child);
		const messages = seeded.filter((entry) => entry.type === "message");
		assert.deepEqual(
			messages.map((entry) => entry.id),
			["user-001", "asst-001", "asst-002", "tool-001", "asst-003", "asst-004", "asst-005", "asst-006"],
		);
		// Roster entries are dropped from the inherited context, and orphaned
		// tool calls are preserved verbatim: pi-ai's transformMessages synthesizes
		// a "No result provided" toolResult for them at the provider boundary.
		assert.equal(JSON.stringify(seeded).includes("subagent_131"), true);
		assert.equal(JSON.stringify(seeded).includes("subagent_137"), true);
		assert.equal(JSON.stringify(seeded).includes("subagent_kill_70"), true);
		assert.equal(JSON.stringify(seeded).includes("roster-001"), false);

		// The full parentId chain must be walkable from the last seeded entry:
		// dropping an entry must re-link its successor, or the child's inherited
		// context silently truncates at the stale link.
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

	void it("creates forked child session files directly", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");

		const triggerUser = {
			type: "message",
			id: "user-trigger",
			parentId: "asst-001",
			message: {
				role: "user",
				content: [{ type: "text", text: "Use subagent to fork this session" }],
			},
		};

		writeFileSync(
			parent,
			`${[SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG, triggerUser]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);

		createForkSessionFileForTest(parent, child);
		const entries = readSessionEntryObjects(child);

		assert.equal(entries[0].type, "session");
		assert.equal(entries[0].parentSession, parent);
		assert.equal(entries.at(-1)?.id, "asst-001");
		assert.ok(!JSON.stringify(entries).includes("Use subagent to fork this session"));
	});

	void it("returns detached launch metadata and steers same-batch completion once", async () => {
		const { pi, sent } = createSendMessageCollector();

		const running = {
			id: "child-123",
			name: "Detached child",
			task: "Do the work",
			mode: "background" as const,
			executionState: "running" as const,
			deliveryState: "detached" as const,
			parentClosePolicy: "terminate" as const,
			blocking: false,
			startTime: Date.now(),
			sessionFile: "/tmp/child-session.jsonl",
		};

		const launched = await getLaunchedSubagentResultForTest(running);
		assert.match(readFirstText(launched), /child-123/);
		assert.match(readFirstText(launched), /resume or stop/);

		const started = getStartedSubagentDetailsForTest(running);
		assert.equal(started.status, "started");
		assert.equal(started.mode, "background");
		assert.equal(started.deliveryState, "detached");
		assert.equal(started.parentClosePolicy, "terminate");

		const cached = routeDetachedSubagentCompletionForTest(pi, running, {
			name: running.name,
			task: running.task,
			summary: "Detached completion summary",
			sessionFile: running.sessionFile,
			exitCode: 0,
			elapsed: 1,
		});

		assert.equal(sent.length, 1);
		assert.partialDeepStrictEqual(sent[0]?.options, { deliverAs: "steer" });
		assert.partialDeepStrictEqual(sent[0]?.message.details, {
			id: running.id,
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			status: "completed",
		});

		assert.equal(cached.deliveredTo, "steer");
		assert.equal(cached.deliveryState, "detached");
		assert.equal(cached.parentClosePolicy, "terminate");
		assert.equal(cached.status, "completed");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "steer");
	});

	void it("recognizes optional dependency resolution failures from node and bun-style errors", () => {
		assert.equal(
			isMissingOptionalDependencyForTest(
				Object.assign(new Error("Cannot find module '@earendil-works/pi-tui' from '/tmp/ext.ts'"), {
					code: "MODULE_NOT_FOUND",
				}),
				"@earendil-works/pi-tui",
			),
			true,
		);
		assert.equal(
			isMissingOptionalDependencyForTest(
				{
					message: "Cannot find module '@earendil-works/pi-tui' from '/tmp/ext.ts'",
				},
				"@earendil-works/pi-tui",
			),
			true,
		);
		assert.equal(
			isMissingOptionalDependencyForTest(
				{ message: "Cannot find package 'typebox' imported from /tmp/ext.ts" },
				"typebox",
			),
			true,
		);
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

		setRunningSubagentForTest(running);
		void completionPromise.then((result) => routeDetachedSubagentCompletionForTest(pi, running, result));

		const launchedPromise = getLaunchedSubagentResultForTest(running);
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
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "wait");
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

		markSubagentBatchBlockingForTest();

		for (const running of [asyncA, asyncB, blocking]) {
			setRunningSubagentForTest(running);
		}

		const launchedPromises = [asyncA, blocking, asyncB].map((running) => getLaunchedSubagentResultForTest(running));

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
			assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "wait");
		}
	});

	void it("renders agent badges while preserving detached and awaited styling slots", () => {
		const base = {
			mode: "background" as const,
			executionState: "running" as const,
			parentClosePolicy: "terminate" as const,
			startTime: Date.now(),
			sessionFile: "/tmp/widget-child.jsonl",
			activity: "Working",
		};

		setRunningSubagentForTest({
			...base,
			id: "child-widget-1",
			name: "Detached child",
			agent: "scout",
			task: "Keep running",
			deliveryState: "detached" as const,
		});
		setRunningSubagentForTest({
			...base,
			id: "child-widget-2",
			name: "Awaited child",
			agent: "researcher",
			task: "Wait here",
			deliveryState: "awaited" as const,
		});
		const widget = renderSubagentWidgetForTest().join("\n");
		assert.match(widget, /Detached child \[scout\]/);
		assert.match(widget, /Awaited child \[researcher\]/);
		assert.doesNotMatch(widget, /\[detached\]|\[awaited\]/);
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

		setRunningSubagentForTest(running);
		void completionPromise.then((result) => routeDetachedSubagentCompletionForTest(pi, running, result));

		const waitPromise = waitForSubagentForTest({ id: running.name });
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
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "wait");
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveryState, "awaited");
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

		setRunningSubagentForTest(running);
		const waited = await waitForSubagentForTest({ id: running.id });
		assert.partialDeepStrictEqual(waited.details, {
			id: running.id,
			status: "pinged",
			deliveryState: "awaited",
			sessionFile: running.sessionFile,
			message: "Please answer",
		});
		assert.equal(getCompletedSubagentResultForTest(running.id), undefined);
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

		setRunningSubagentForTest(running);
		const first = await waitForSubagentForTest({ id: running.name });
		const second = await waitForSubagentForTest({ id: running.name });
		assert.partialDeepStrictEqual(first.details, { status: "completed" });
		assert.partialDeepStrictEqual(second.details, { status: "completed", id: running.id });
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

		seedSubagentSessionFileForTest("fork", parent, child, dir);

		assert.equal(existsSync(child), true);
		const entries = readSessionEntryObjects(child);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].type, "session");

		// SAFETY: entries[0] is the child session header; its writer records the parent file as parentSession.
		assert.equal((entries[0] as { parentSession?: string }).parentSession, parent);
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

		seedSubagentSessionFileForTest("fork", parent, child, dir, { activeLeafId: "roster-1" });

		assert.equal(existsSync(child), true);
		const entries = readSessionEntryObjects(child);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].type, "session");
		// SAFETY: entries[0] is the child session header; its writer records the parent file as parentSession.
		assert.equal((entries[0] as { parentSession?: string }).parentSession, parent);
		assert.equal(JSON.stringify(entries).includes("subagent_roster"), false);
	});
});
