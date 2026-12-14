import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import { initializeSpawnWidthForSession, resetSpawnWidthForTest } from "../../runtime/spawn-width.ts";
import { getSessionCacheDir } from "../../cache-paths.ts";
import { registerSwarmMode } from "../swarm-mode.ts";
import { setKeyTextPlatformForTest } from "../../runtime/extension-keybindings.ts";
import { assert, createTestDir, describe, it, waitUntil } from "../../../test/support/index.ts";
import { createCommittedRepository, isolateGitForSuite } from "../../../test/support/git-repository.ts";
import { receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

// WARNING: Pi names alt "option" on macOS; these expectations are written for the other platforms, whatever machine runs them.
setKeyTextPlatformForTest("linux");

isolateGitForSuite();

const INSTRUCTIONS = "pi-subagents:swarm-instructions";

const STOP = "pi-subagents:swarm-stop";

const RESTART = "pi-subagents:swarm-restart";

const STATE = "pi-subagents:swarm";

const WAIT_MS = 5000;

const BOARD_HEADER = [
	"| # | Task | Files | Waits for | Agent | Child | State | Result |",
	"|---|------|-------|-----------|-------|-------|-------|--------|",
];

interface SwarmSessionOptions {
	persisted?: boolean;
	orchestrator?: boolean;
	environment?: Record<string, string>;
	dir?: string;
	skillPaths?: string[];
}

async function swarmSession(t: TestContext, options: SwarmSessionOptions = {}) {
	const notices: string[] = [];
	const control = { running: 0 };

	const receiver = await receiverSdkSession(t, {
		persisted: options.persisted ?? true,
		dir: options.dir,
		skillPaths: options.skillPaths,
		notify: (message) => notices.push(message),
		after: [
			(pi) =>
				registerSwarmMode(pi, {
					environment: options.environment ?? {},
					isOrchestratorMode: () => options.orchestrator === true,
					getRunningChildCount: () => control.running,
				}),
		],
	});

	const { session } = receiver;

	async function settle(replies: number) {
		await waitUntil(() => receiver.replies >= replies && session.isIdle, `${replies} replies`, WAIT_MS);
		await session.waitForIdle();
	}

	return { receiver, session, notices, control, settle };
}

type SwarmSession = Awaited<ReturnType<typeof swarmSession>>;

function contextMessages(h: SwarmSession) {
	const messages = h.session.sessionManager
		.buildSessionProjection()
		.messages.filter((message) => message.role !== "system");

	return messages.map((message) => {
		if (message.role === "custom")
			return { role: "custom", customType: message.customType, text: contentText(message.content) };

		if (message.role === "user") return { role: "user", text: contentText(message.content) };

		return { role: message.role, text: "" };
	});
}

function messagesOfType(h: SwarmSession, customType: string) {
	return contextMessages(h).filter((message) => message.customType === customType);
}

function stateEntries(h: SwarmSession) {
	return h.session.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "custom" && entry.customType === STATE ? [entry.data] : []));
}

function onState(h: SwarmSession, boardFile: string) {
	return {
		version: 1,
		active: true,
		sessionId: h.session.sessionManager.getSessionId(),
		boardFile,
		resultsFolder: join(boardFile, "..", "results"),
	};
}

function boardPathOf(h: SwarmSession) {
	const [first] = messagesOfType(h, INSTRUCTIONS);
	const match = first?.text.match(/Keep the plan in (\S+),/);
	assert.ok(match?.[1], "the instructions name the board file");

	return match[1];
}

function writeBoardRows(boardFile: string, states: readonly string[]) {
	const rows = states.map(
		(state, index) => `| ${index + 1} | piece ${index + 1} | a.ts | - | worker | piece-${index + 1} | ${state} | ok |`,
	);

	writeFileSync(boardFile, ["# Swarm board", "Task: x", "", ...BOARD_HEADER, ...rows, ""].join("\n"));
}

async function startSwarm(h: SwarmSession, task = "Fix the parser\nand its tests") {
	await h.session.prompt(`/swarm ${task}`);
	await h.settle(1);
}

void describe("/swarm", () => {
	void it("turns swarm mode on: a new board, the instructions once, then the user's task as their own message", async (t) => {
		const h = await swarmSession(t);

		await startSwarm(h);

		const messages = contextMessages(h);
		const instructionsAt = messages.findIndex((message) => message.customType === INSTRUCTIONS);
		assert.equal(messagesOfType(h, INSTRUCTIONS).length, 1);
		assert.deepEqual(messages[instructionsAt + 1], { role: "user", text: "Fix the parser\nand its tests" });
		const instructions = messages[instructionsAt]?.text ?? "";
		assert.match(instructions, /At most 16 subagents run at once\./);
		const boardFile = boardPathOf(h);
		assert.equal(
			boardFile,
			join(
				getSessionCacheDir(h.session.sessionManager.getCwd(), h.session.sessionManager.getSessionId()),
				"swarm",
				"1",
				"board.md",
			),
			"the board is a working file in the session's cache folder",
		);
		assert.ok(instructions.includes(`write your full result to ${join(boardFile, "..", "results")}/<your name>.md`));
		assert.ok(existsSync(join(boardFile, "..", "results")), "the results folder exists");
		assert.equal(
			readFileSync(boardFile, "utf8"),
			[
				"# Swarm board",
				"Task: Fix the parser",
				"States: todo, running, done, failed, dropped. Only the lead edits this file, one row at a time.",
				"",
				...BOARD_HEADER,
				"",
			].join("\n"),
		);
		assert.deepEqual(stateEntries(h).at(-1), onState(h, boardFile));
	});

	void it("sends the task as typed input, so a skill command at its start loads the skill", async (t) => {
		const skillDir = join(createTestDir(), "fixture");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: fixture\ndescription: Test skill\n---\n\nFIXTURE-SKILL-BODY\n",
		);
		const h = await swarmSession(t, { skillPaths: [skillDir] });

		await startSwarm(h, "/skill:fixture Fix the parser");

		const task = contextMessages(h).findLast((message) => message.role === "user")?.text ?? "";
		assert.match(task, /^<skill name="fixture"/);
		assert.match(task, /FIXTURE-SKILL-BODY/);
		assert.match(task, /Fix the parser$/);
	});

	void it("cuts a long first line of the task to a short board title", async (t) => {
		const h = await swarmSession(t);
		const longTask = `Implement ${"every module of the repository ".repeat(8)}now`;

		await startSwarm(h, longTask);

		const title = readFileSync(boardPathOf(h), "utf8").split("\n")[1] ?? "";
		assert.equal(title, `Task: ${longTask.slice(0, 99)}…`);
	});

	void it("adds a task to the active swarm with one line in front and no second copy of the instructions", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);

		await h.session.prompt("/swarm Also update the docs");
		await h.settle(2);

		assert.equal(messagesOfType(h, INSTRUCTIONS).length, 1);
		assert.deepEqual(
			contextMessages(h).findLast((message) => message.role === "user"),
			{
				role: "user",
				text: `Add this to the swarm; the rules and the board (${boardFile}) are unchanged.\nAlso update the docs`,
			},
		);
	});

	void it("puts the instructions right before the task, in the same turn, when the lead is busy", async (t) => {
		const h = await swarmSession(t);
		h.receiver.holdReplies();
		const running = h.session.prompt("Look around first");
		await waitUntil(() => h.session.isStreaming, "the first run", WAIT_MS);

		await h.session.prompt("/swarm Fix the parser");
		h.receiver.releaseReplies();
		await running;
		await h.settle(2);

		const messages = contextMessages(h);
		const instructionsAt = messages.findIndex((message) => message.customType === INSTRUCTIONS);
		assert.ok(instructionsAt > 0, "the instructions follow the earlier run");
		assert.deepEqual(messages[instructionsAt + 1], { role: "user", text: "Fix the parser" });
	});

	void it("stops the swarm: state off, the stop instruction to the lead, a later /swarm starts a new board", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);

		await h.session.prompt("/swarm stop");
		await h.settle(2);

		assert.equal(messagesOfType(h, STOP).length, 1);
		assert.match(messagesOfType(h, STOP)[0]?.text ?? "", /^The user stopped the swarm\. Start no new tasks for it\./);
		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false });

		await h.session.prompt("/swarm Second round");
		await h.settle(3);
		assert.equal(
			messagesOfType(h, INSTRUCTIONS).length,
			1,
			"the rules are still in the conversation, so no second copy",
		);
		const [restart] = messagesOfType(h, RESTART);
		const secondBoard = restart?.text.match(/the board is (\S+\/swarm\/2\/board\.md),/)?.[1];
		assert.ok(secondBoard, "the restart message names the new board");
		assert.equal(
			restart?.text,
			`Swarm mode is on again. The swarm rules above still apply, with these changes: the board is ${secondBoard}, results go to ${join(secondBoard, "..", "results")}, and at most 16 subagents run at once.`,
		);
		assert.deepEqual(stateEntries(h).at(-1), onState(h, secondBoard));
		assert.deepEqual(contextMessages(h).at(-2), { role: "user", text: "Second round" });
	});

	void it("allows one start or stop per busy run: /swarm, /swarm stop, /swarm keeps the first board and adds the second task", async (t) => {
		const h = await swarmSession(t);
		h.receiver.holdReplies();
		const running = h.session.prompt("Look around first");
		await waitUntil(() => h.session.isStreaming, "the first run", WAIT_MS);

		await h.session.prompt("/swarm First task");
		const entriesBeforeStop = h.session.sessionManager.getEntries().length;
		await h.session.prompt("/swarm stop");
		assert.match(h.notices.at(-1) ?? "", /has not read the last \/swarm yet.*run the command again when its turn ends/);
		assert.equal(h.session.sessionManager.getEntries().length, entriesBeforeStop, "the refused stop changed nothing");
		await h.session.prompt("/swarm Second task");
		h.receiver.releaseReplies();
		await running;
		await h.session.waitForIdle();

		const boardFile = boardPathOf(h);
		const texts = contextMessages(h).map((message) => message.customType ?? message.text);
		const instructionsAt = texts.indexOf(INSTRUCTIONS);
		assert.equal(texts[instructionsAt + 1], "First task");

		const additionAt = texts.indexOf(
			`Add this to the swarm; the rules and the board (${boardFile}) are unchanged.\nSecond task`,
		);

		assert.ok(additionAt > instructionsAt + 1, JSON.stringify(texts));
		assert.equal(messagesOfType(h, INSTRUCTIONS).length, 1);
		assert.deepEqual(messagesOfType(h, RESTART), []);
		assert.deepEqual(messagesOfType(h, STOP), []);
		assert.deepEqual(stateEntries(h).at(-1), onState(h, boardFile));
		assert.deepEqual(readdirSync(join(boardFile, "..", "..")), ["1"], "only the first board exists");

		await h.session.prompt("/swarm stop");
		await h.session.waitForIdle();
		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false }, "the settled run cleared the memory");
	});

	void it("refuses a start after a stop queued in the same busy run, and creates no board", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);
		h.receiver.holdReplies();
		const running = h.session.prompt("Look around first");
		await waitUntil(() => h.session.isStreaming, "the second run", WAIT_MS);

		await h.session.prompt("/swarm stop");
		await h.session.prompt("/swarm Second round");
		assert.match(h.notices.at(-1) ?? "", /has not read the last \/swarm yet/);
		h.receiver.releaseReplies();
		await running;
		await h.session.waitForIdle();

		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false });
		assert.deepEqual(messagesOfType(h, RESTART), []);
		assert.equal(contextMessages(h).filter((message) => message.text.includes("Second round")).length, 0);
		assert.deepEqual(readdirSync(join(boardFile, "..", "..")), ["1"], "no second board");
	});

	void it("sends the full instructions on a restart after a context edit removed the earlier copy", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		await h.session.prompt("/swarm stop");
		await h.settle(2);
		const manager = h.session.sessionManager;

		const entry = manager
			.getBranch()
			.find((candidate) => candidate.type === "custom_message" && candidate.customType === INSTRUCTIONS);

		assert.ok(entry);
		manager.appendContextEdit(entry.id, null);
		assert.deepEqual(messagesOfType(h, INSTRUCTIONS), []);

		await h.session.prompt("/swarm Second round");
		await h.settle(3);

		assert.equal(messagesOfType(h, INSTRUCTIONS).length, 1);
		assert.deepEqual(messagesOfType(h, RESTART), []);
		assert.match(messagesOfType(h, INSTRUCTIONS)[0]?.text ?? "", /\/swarm\/2\/board\.md/);
	});

	void it("only tells the user when /swarm stop finds no active swarm", async (t) => {
		const h = await swarmSession(t);

		await h.session.prompt("/swarm stop");

		assert.deepEqual(h.notices, ["No swarm is active."]);
		assert.equal(h.receiver.replies, 0);
		assert.deepEqual(stateEntries(h), []);
		assert.deepEqual(messagesOfType(h, STOP), []);
	});

	void it("shows the state and the board without changing anything when given no text", async (t) => {
		const h = await swarmSession(t);
		await h.session.prompt("/swarm");
		assert.match(h.notices.at(-1) ?? "", /^No swarm is active\.\nUsage: \/swarm <task>/);

		await startSwarm(h);
		const entries = h.session.sessionManager.getEntries().length;
		await h.session.prompt("/swarm");

		assert.match(h.notices.at(-1) ?? "", new RegExp(`^A swarm is active\\. Board: ${boardPathOf(h)}\\nUsage:`));
		assert.equal(h.session.sessionManager.getEntries().length, entries);
		assert.equal(h.receiver.replies, 1);
	});
});

void describe("the end of a swarm", () => {
	void it("turns swarm mode off with one notice once every row is done or dropped and no child runs", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);
		writeBoardRows(boardFile, ["done", "dropped"]);
		h.control.running = 1;

		await h.session.prompt("Report");
		await h.settle(2);
		assert.deepEqual(stateEntries(h).at(-1), onState(h, boardFile), "a running child keeps the swarm on");

		h.control.running = 0;
		await h.session.prompt("Report again");
		await h.settle(3);

		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false });
		assert.equal(h.notices.filter((notice) => notice.startsWith("The swarm is finished")).length, 1);
		await h.session.prompt("/swarm");
		assert.match(h.notices.at(-1) ?? "", /^No swarm is active\./);
	});

	void it("turns swarm mode off with a notice when its board was deleted, since it could never finish", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);
		rmSync(join(boardFile, "..", ".."), { recursive: true });

		await h.session.prompt("Report");
		await h.settle(2);

		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false });
		assert.deepEqual(
			h.notices.filter((notice) => notice.includes("is gone")),
			[`Swarm mode is off: its board ${boardFile} is gone.`],
		);
		await h.session.prompt("/swarm");
		assert.match(h.notices.at(-1) ?? "", /^No swarm is active./);
	});

	void it("turns a swarm off at /swarm when its board was deleted, so a new task starts a new board", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);
		rmSync(boardFile);

		await h.session.prompt("/swarm Second round");
		await h.settle(2);

		assert.ok(h.notices.includes(`Swarm mode is off: its board ${boardFile} is gone.`), h.notices.join("\n"));
		const [restart] = messagesOfType(h, RESTART);
		assert.ok(restart?.text.includes("/swarm/2/board.md"), "the task started a second board");
	});

	void it("reads a table the lead rewrote with its own columns and no separator row, as a live Sonnet lead did", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);

		writeFileSync(
			boardFile,
			[
				"| task | files | waits | agent | state |",
				"| fix 4 files + pair.txt | src/*.txt | - | lead (too small to split) | done |",
				"",
			].join("\n"),
		);
		await h.session.prompt("Report");
		await h.settle(2);

		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false });
	});

	void it("stays on while a row is open, the board has no rows, or the board cannot be parsed", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);

		const boards = [
			() => writeBoardRows(boardFile, ["done", "running"]),
			() => writeBoardRows(boardFile, []),
			() => {
				writeBoardRows(boardFile, ["done", "dropped"]);
				writeFileSync(boardFile, `${readFileSync(boardFile, "utf8")}| 3 | piece 3 | done |\n`);
			},
			() => writeFileSync(boardFile, "# Swarm board\nThe lead rewrote this as prose.\n"),
			() => {
				writeBoardRows(boardFile, ["done"]);
				writeFileSync(
					boardFile,
					`${readFileSync(boardFile, "utf8")}2 | piece 2 | a.ts | - | worker | piece-2 | running | - |\n`,
				);
			},
		];

		for (const [index, writeBoard] of boards.entries()) {
			writeBoard();
			// oxlint-disable-next-line no-await-in-loop -- each board is checked after its own run
			await h.session.prompt(`Report ${index}`);
			// oxlint-disable-next-line no-await-in-loop -- each board is checked after its own run
			await h.settle(index + 2);
			assert.deepEqual(stateEntries(h).at(-1), onState(h, boardFile), `board ${index} keeps the swarm on`);
		}

		assert.deepEqual(
			h.notices.filter((notice) => notice.startsWith("The swarm is finished")),
			[],
		);
	});
});

async function assertRefused(h: SwarmSession, expected: RegExp) {
	await h.session.prompt("/swarm Fix the parser");

	assert.match(h.notices.at(-1) ?? "", expected);
	assert.equal(h.receiver.replies, 0);
	assert.deepEqual(stateEntries(h), []);
	assert.deepEqual(messagesOfType(h, INSTRUCTIONS), []);
	const { sessionManager } = h.session;
	assert.ok(!existsSync(join(getSessionCacheDir(sessionManager.getCwd(), sessionManager.getSessionId()), "swarm")));
}

void describe("what /swarm refuses", () => {
	void it("refuses in orchestrator mode and says how to turn it off", async (t) => {
		const h = await swarmSession(t, { orchestrator: true });

		await assertRefused(h, /orchestrator mode.*Turn orchestrator mode off \(\/subagents or Alt\+S/);
	});

	void it("refuses while PI_SUBAGENT_MAX_SPAWN_WIDTH is invalid, since no subagent could launch", async (t) => {
		const h = await swarmSession(t);
		initializeSpawnWidthForSession({ PI_SUBAGENT_MAX_SPAWN_WIDTH: "0" });
		t.after(() => resetSpawnWidthForTest());

		await assertRefused(h, /PI_SUBAGENT_MAX_SPAWN_WIDTH must be a whole number from 1 to 256/);
	});

	void it("refuses in a session without a session file", async (t) => {
		const h = await swarmSession(t, { persisted: false });

		await assertRefused(h, /needs a saved session/);
	});

	void it("refuses when Pi's agent folder lies inside a checkout of the repository", async (t) => {
		const dir = createCommittedRepository(createTestDir());
		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, ".cache");
		const h = await swarmSession(t, { dir });

		await assertRefused(h, /is inside .*a checkout of this repository.*Set PI_SUBAGENT_CACHE_DIR/);
	});

	void it("refuses when Git cannot read the repository of the folder, and names Git's error", async (t) => {
		const dir = createCommittedRepository(createTestDir());
		writeFileSync(join(dir, ".git", "HEAD"), "garbage\n");
		const h = await swarmSession(t, { dir });

		await assertRefused(h, /cannot tell whether .* is inside a checkout.*Git does not recognize it as a repository/);
	});

	void it("refuses when GIT_CEILING_DIRECTORIES hides an enclosing checkout, and names its folder", async (t) => {
		const dir = createCommittedRepository(createTestDir());
		const nested = join(dir, "nested");
		mkdirSync(nested);
		process.env.GIT_CEILING_DIRECTORIES = dir;
		t.after(() => delete process.env.GIT_CEILING_DIRECTORIES);
		const h = await swarmSession(t, { dir: nested });

		await assertRefused(h, /has a \.git entry that Git does not see from .*GIT_CEILING_DIRECTORIES/);
		assert.ok(h.notices.at(-1)?.includes(`${realpathSync(dir)} has a .git entry`), h.notices.at(-1));
	});

	void it("is not a command of a child session", async (t) => {
		const h = await swarmSession(t, { environment: { PI_SUBAGENT_SESSION: "/tmp/child.jsonl" } });

		assert.equal(h.session.extensionRunner.getCommand("swarm"), undefined);
	});
});

void describe("swarm state across the session", () => {
	void it("rebuilds the active swarm after /reload and adds to the same board", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);

		await h.session.reload();
		await h.session.prompt("/swarm");
		assert.match(h.notices.at(-1) ?? "", new RegExp(`^A swarm is active\\. Board: ${boardFile}`));

		await h.session.prompt("/swarm One more piece");
		await h.settle(2);
		assert.equal(messagesOfType(h, INSTRUCTIONS).length, 1);
		assert.match(contextMessages(h).at(-2)?.text ?? "", /^Add this to the swarm;/);
	});

	void it("follows the branch: navigating to before the swarm turns it off for that branch", async (t) => {
		const h = await swarmSession(t);
		await h.session.prompt("Before the swarm");
		const beforeSwarm = h.session.sessionManager.getLeafId();
		assert.ok(beforeSwarm);
		await startSwarm(h);

		await h.session.navigateTree(beforeSwarm);
		await h.session.prompt("/swarm");

		assert.match(h.notices.at(-1) ?? "", /^No swarm is active\./);
	});

	void it("puts exactly one copy of the instructions back after a compaction, without starting a run", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		await h.session.prompt("Next step");

		for (const round of [1, 2]) {
			const repliesBefore = h.receiver.replies;
			// oxlint-disable-next-line no-await-in-loop -- compactions run one after another
			await h.session.compact();

			const copies = messagesOfType(h, INSTRUCTIONS);
			assert.equal(copies.length, 1, `one copy after compaction ${round}`);
			assert.match(copies[0]?.text ?? "", /\n\nThe swarm is still active\. Read the board again before you act\.$/);
			assert.equal(h.receiver.replies, repliesBefore, "the compaction started no run");
			assert.ok(h.session.isIdle, "the session stays idle after the compaction");
			// oxlint-disable-next-line no-await-in-loop -- compactions run one after another
			await h.session.prompt(`Step after compaction ${round}`);
		}
	});

	void it("stores one reminder, without a run, when /tree lands on a compaction that lacks the instructions", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const manager = h.session.sessionManager;
		const compaction = manager.appendCompaction("summary", manager.getLeafId() ?? "", 100);
		const compactionEntry = manager.getEntry(compaction);
		assert.ok(compactionEntry?.type === "compaction");

		await h.session.extensionRunner.emit({
			type: "session_compact",
			compactionEntry,
			fromExtension: false,
			reason: "manual",
			willRetry: false,
		});

		await h.session.navigateTree(compaction);

		assert.equal(messagesOfType(h, INSTRUCTIONS).length, 1);
		const projection = manager.buildSessionProjection().messages;
		const sent = await h.session.extensionRunner.emitContext(projection);
		assert.equal(sent.length, projection.length, "the request needs no unstored copy");
		assert.equal(h.receiver.replies, 1, "the restore started no run");
	});

	void it("stores one reminder at session start when the swarm is on and the conversation lacks the instructions", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const manager = h.session.sessionManager;
		manager.appendCompaction("summary", manager.getLeafId() ?? "", 100);
		assert.equal(messagesOfType(h, INSTRUCTIONS).length, 0);

		await h.session.reload();

		const copies = messagesOfType(h, INSTRUCTIONS);
		assert.equal(copies.length, 1);
		assert.match(copies[0]?.text ?? "", /The swarm is still active\. Read the board again before you act\.$/);
		assert.equal(h.receiver.replies, 1, "the restore started no run");
	});

	void it("starts a fork or clone of the session with swarm mode off and its own board", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const originalBoard = boardPathOf(h);
		const boardText = readFileSync(originalBoard, "utf8");
		const manager = h.session.sessionManager;
		const originalId = manager.getSessionId();
		const originalFile = manager.getSessionFile();

		manager.createBranchedSession(manager.getLeafId() ?? "");
		await h.session.extensionRunner.emit({ type: "session_start", reason: "fork", previousSessionFile: originalFile });
		assert.notEqual(manager.getSessionId(), originalId);

		await h.session.prompt("/swarm");
		assert.match(h.notices.at(-1) ?? "", /^No swarm is active\./);
		await h.session.prompt("/swarm Work in the clone");
		await h.settle(2);
		const cloneBoard = messagesOfType(h, RESTART)[0]?.text.match(/the board is (\S+\/board\.md),/)?.[1];
		assert.ok(cloneBoard);
		assert.ok(cloneBoard.includes(manager.getSessionId()), cloneBoard);
		assert.deepEqual(stateEntries(h).at(-1), onState(h, cloneBoard));
		assert.equal(readFileSync(originalBoard, "utf8"), boardText, "the original session's board is untouched");
	});

	void it("carries one unstored copy in each request until the reminder is in the session", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);

		const withoutInstructions = h.session.sessionManager
			.buildSessionProjection()
			.messages.filter((message) => message.role !== "custom");

		const added = await h.session.extensionRunner.emitContext(withoutInstructions);

		const kept = await h.session.extensionRunner.emitContext(
			h.session.sessionManager.buildSessionProjection().messages,
		);

		const copiesIn = (messages: typeof added) =>
			messages.filter((message) => message.role === "custom" && message.customType === INSTRUCTIONS).length;

		assert.equal(copiesIn(added), 1);
		assert.equal(copiesIn(kept), 1);
	});
});
