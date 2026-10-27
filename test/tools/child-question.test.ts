import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TestContext } from "node:test";
import { join } from "node:path";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { openParentInbox } from "../../src/runtime/parent-inbox.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import {
	claimLetter,
	inboxPathForSession,
	isClaimAccepted,
	listClaimedLetters,
	listPendingLetters,
	markClaimAccepted,
	takeReceipt,
	writeReceipt,
} from "../../src/session/inbox.ts";
import { readMessageLog } from "../../src/session/tree-directory.ts";
import { registerParentMessaging } from "../../src/tools/parent-messaging.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	answerLetters,
	childSessionFile,
	drive,
	exitedPid,
	loadChild,
	mockExit,
	PAST_FORCED_EXIT_MS,
	QUESTION,
	sidecar,
	textOf,
} from "../support/child-question.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	extensionContext,
	ExtensionRecorder,
	it,
	toolContext,
} from "../support/index.ts";
import { sessionShutdownEvent, sessionStartEvent } from "./extension-events.ts";

/**
 * A child's `subagent_message` with `kind: "question"` to its own parent,
 * through the real child extension (ADR 0006, "Questions"): the checks in
 * their order, the two paths, and what each path leaves behind (the
 * "needs input" outcome in the `.exit` sidecar, the forced exit, an open
 * question). The parent is either a faithful fake that claims letters and
 * writes receipts as a receiver does, or the real top-level receiver.
 */

/** A parent session that has recorded nothing yet; a restarted parent process reuses it. */
function newParentSession(): SessionManager {
	const dir = createTestDir();

	return SessionManager.create(dir, dir);
}

/** A parent process that crashed: its receiver stops, and the next process starts with fresh messaging state. */
function crashParentProcess(): void {
	globalThis.piSubagentsMessageReceiverV1?.active?.close();
	globalThis.piSubagentsMessageReceiverV1 = undefined;
	globalThis.piSubagentsParentInboxV1 = undefined;
}

/**
 * A real top-level parent that launched the child at `childSession`; `awaited` puts it in a sync wait for it.
 * Its receiver starts with the launch, or, with `deferReceiver`, when the test calls `startReceiver`.
 */
function realParent(
	t: TestContext,
	childSession: string,
	mode: "tui" | "print",
	awaited: boolean,
	deferReceiver = false,
	sessionManager = newParentSession(),
) {
	const parent = new ExtensionRecorder();
	registerParentMessaging(parent.api, () => true, {}, { pollIntervalMs: 20 });
	// Pi's agent loop has a live abort signal while the parent runs.
	const loop = new AbortController();

	const ctx = extensionContext({
		mode,
		hasUI: mode === "tui",
		cwd: "/repo",
		sessionManager,
		isIdle: () => false,
		signal: loop.signal,
	});

	parent.emit(sessionStartEvent(), ctx);
	parent.emit({ type: "agent_start" }, ctx);

	const launch: RunningSubagent = {
		id: "c1",
		name: "scout",
		agent: "worker",
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: awaited ? "awaited" : "detached",
		parentClosePolicy: "terminate",
		startTime: 0,
		sessionFile: childSession,
	};

	// A sync launch or subagent_wait owns the result.
	if (awaited) launch.resultOwner = { kind: "wait", ownerId: "wait:1" };

	runningSubagents.set("c1", launch);
	const inbox = inboxPathForSession(sessionManager.getSessionFile() ?? "");
	const startReceiver = () => assert.equal(openParentInbox(sessionManager.getSessionFile(), {}), inbox);

	if (!deferReceiver) startReceiver();
	t.after(() => parent.emit(sessionShutdownEvent(), ctx));

	return { parent, inbox, startReceiver };
}

/** The letter id in a letter file name (`<order time>-<sequence>-<letter id>.json`). */
function letterIdOf(fileName: string): string {
	return fileName.replace(/^.*-(m-[0-9a-f]{8})\.json$/, "$1");
}

/** A receipt file that is not JSON: the sender's receipt reader throws on it. */
function writeUnreadableReceipt(inbox: string, id: string): void {
	mkdirSync(join(inbox, "receipts"), { recursive: true });
	writeFileSync(join(inbox, "receipts", `${id}.json`), "{ not json");
}

/** The details of every message a parent showed its model. */
function shownDetails(parent: ExtensionRecorder): unknown[] {
	return parent.sentMessages.map(({ message }) => message.details);
}

afterEach(() => {
	runningSubagents.clear();
});

void describe("a child's question to its own parent (ADR 0006, Questions)", () => {
	void it("live: a parent that can answer while the child runs holds the question open, and the run goes on", async (t) => {
		const exit = mockExit(t);
		const child = loadChild(t);

		const result = await drive(t, child.ask({}), () =>
			answerLetters(child.parentInbox, "accepted", "idle; this request starts a turn"),
		);

		const text = textOf(result);
		assert.match(text, /^Accepted by parent \(idle; this request starts a turn\)\. Message id: (m-[0-9a-f]{8})\. /);
		assert.match(text, /Your question is open: keep working on what does not need the answer/);
		assert.equal(result.terminate, undefined, "a live question does not end the turn");
		assert.equal(sidecar(child.sessionFile), undefined, "no outcome is recorded");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(exit.mock.callCount(), 0);
	});

	void it("ask and end: a parent in a sync wait for this child declines it unshown, and the run ends at once as needs input", async (t) => {
		const exit = mockExit(t);
		const sessionFile = childSessionFile();
		const { parent, inbox } = realParent(t, sessionFile, "tui", true);
		const child = loadChild(t, { sessionFile, parentInbox: inbox });

		const result = await drive(t, child.ask({}));

		assert.match(
			textOf(result),
			/^Your parent cannot answer while you run \(your parent waits for your result and reads nothing until you finish\)\. Your question is recorded as the outcome of this run, "needs input"/,
		);
		assert.equal(result.terminate, true);
		assert.deepEqual(parent.sentMessages, [], "the parent never shows the declined question");
		assert.deepEqual(listPendingLetters(child.parentInbox), []);
		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
		t.mock.timers.tick(0);
		assert.equal(child.shutdowns(), 1, "the session is asked to shut down");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.deepEqual(
			exit.mock.calls.map((call) => call.arguments),
			[[0]],
			"the forced exit ends a model that keeps calling tools",
		);
	});

	// Ticket 15: a print-mode parent keeps its run open for the children it runs (the durable turn), so it takes the
	// question live; the shown question is a steer its held run continues with (`test/runtime/durable-turn.test.ts`).
	void it("live: a print-mode parent with the durable turn holds the question of a child it runs, and the run goes on", async (t) => {
		const exit = mockExit(t);
		const sessionFile = childSessionFile();
		const { parent, inbox } = realParent(t, sessionFile, "print", false);
		const child = loadChild(t, { sessionFile, parentInbox: inbox });

		const result = await drive(t, child.ask({}));

		assert.match(textOf(result), /^Accepted by parent \(.*\)\. Message id: m-[0-9a-f]{8}\. .*Your question is open/s);
		assert.equal(result.terminate, undefined, "a live question does not end the turn");
		assert.equal(sidecar(child.sessionFile), undefined, "no outcome is recorded");
		const shown = shownDetails(parent);
		assert.equal(shown.length, 1);
		assert.match(JSON.stringify(shown[0]), /"kind":"question"/, "the parent shows the question");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(exit.mock.callCount(), 0);
	});

	void it("ask and end: a print-mode parent without the durable turn (PI_SUBAGENT_DISABLE_DURABLE_TURN=1) declines it, also when it does not wait for this child", async (t) => {
		mockExit(t);
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
		const sessionFile = childSessionFile();
		const { parent, inbox } = realParent(t, sessionFile, "print", false);
		const child = loadChild(t, { sessionFile, parentInbox: inbox });

		const result = await drive(t, child.ask({}));

		assert.match(textOf(result), /\(your parent runs in print mode and reads nothing until you finish\)/);
		assert.equal(result.terminate, true);
		assert.deepEqual(parent.sentMessages, []);
		assert.equal(sidecar(child.sessionFile)?.type, "ping");
	});

	// ADR 0006, "Recover": a parent that crashed after it claimed the question and before its intake decided the path.
	for (const [label, mode, awaited, reason] of [
		[
			"in a sync wait for this child",
			"tui",
			true,
			"your parent waits for your result and reads nothing until you finish",
		],
		[
			"in print mode without the durable turn",
			"print",
			false,
			"your parent runs in print mode and reads nothing until you finish",
		],
	] as const) {
		void it(`ask and end after a crash: a parent ${label} that takes over the unprocessed claim declines it, and never shows it`, async (t) => {
			mockExit(t, ["setTimeout", "Date"]);

			if (mode === "print") process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
			const sessionFile = childSessionFile();
			const { parent, inbox, startReceiver } = realParent(t, sessionFile, mode, awaited, true);
			const child = loadChild(t, { sessionFile, parentInbox: inbox });
			let crashed = false;

			const result = await drive(t, child.ask({}), () => {
				const [name] = listPendingLetters(inbox);

				if (crashed || !name) return;
				// The parent's previous process claimed the question, then crashed before its intake.
				assert.ok(claimLetter(inbox, name));
				crashed = true;
				startReceiver();
			});

			assert.ok(textOf(result).startsWith(`Your parent cannot answer while you run (${reason}).`), textOf(result));
			assert.equal(result.terminate, true);
			assert.equal(sidecar(child.sessionFile)?.type, "ping", "the question travels in the needs input outcome");
			assert.deepEqual(shownDetails(parent), [], "the parent never shows it as a letter");
			assert.deepEqual(listClaimedLetters(inbox), []);
		});
	}

	void it("after a crash, a question the parent had already accepted is shown again, not declined", async (t) => {
		mockExit(t, ["setTimeout", "Date"]);
		const sessionFile = childSessionFile();
		const { parent, inbox, startReceiver } = realParent(t, sessionFile, "print", false, true);
		const child = loadChild(t, { sessionFile, parentInbox: inbox });
		let id: string | undefined;

		const result = await drive(t, child.ask({}), () => {
			const [name] = listPendingLetters(inbox);
			const claimed = !id && name ? claimLetter(inbox, name) : undefined;

			if (!claimed) return;
			// The parent's previous process accepted the question and crashed before its transcript recorded it.
			markClaimAccepted(claimed);
			writeReceipt(inbox, { id: claimed.id, verdict: "accepted", detail: "idle; this request starts a turn" });
			id = claimed.id;
		});

		assert.match(textOf(result), /^Accepted by parent \(idle; this request starts a turn\)\..*Your question is open/);
		startReceiver();
		assert.deepEqual(
			shownDetails(parent),
			[
				{
					letterId: id,
					kind: "question",
					relation: "child",
					from: { name: "scout", agent: "worker" },
					replyTo: undefined,
				},
			],
			"the accepted question is shown again",
		);
		assert.equal(takeReceipt(inbox, id ?? ""), undefined, "and gets no second receipt");
	});

	void it("a question recovery shows to a live parent is marked accepted: after a second crash, a print-mode parent shows it again instead of declining it", async (t) => {
		mockExit(t, ["setTimeout", "Date"]);
		const sessionFile = childSessionFile();
		const session = newParentSession();
		const first = realParent(t, sessionFile, "tui", false, true, session);
		const child = loadChild(t, { sessionFile, parentInbox: first.inbox });
		let crashed = false;

		const result = await drive(t, child.ask({}), () => {
			const [name] = listPendingLetters(first.inbox);

			if (crashed || !name) return;
			// The parent's earlier process claimed the question and crashed before its intake.
			assert.ok(claimLetter(first.inbox, name));
			crashed = true;
			first.startReceiver();
		});

		// Recovery writes no receipt, so the child's wait ends without one: the live path.
		assert.match(textOf(result), /^Queued for parent: no receipt yet\..*Your question is open/);
		assert.equal(shownDetails(first.parent).length, 1, "the live parent shows the recovered question");
		const [claimed] = listClaimedLetters(first.inbox);
		assert.ok(claimed);
		assert.equal(isClaimAccepted(claimed), true, "the live decision is recorded on the claim");

		// The parent crashes again before its transcript records the letter, and comes back in print mode.
		crashParentProcess();
		const second = realParent(t, sessionFile, "print", false, true, session);
		second.startReceiver();

		assert.equal(shownDetails(second.parent).length, 1, "shown again, not declined");
		assert.equal(takeReceipt(first.inbox, claimed.id), undefined, "no declined receipt");
		assert.deepEqual(
			listClaimedLetters(first.inbox).map((letter) => letter.id),
			[claimed.id],
		);
	});

	void it("a parent that accepts a question marks its claim accepted until its transcript records the letter", async (t) => {
		mockExit(t, ["setTimeout", "Date"]);
		const sessionFile = childSessionFile();
		const { parent, inbox } = realParent(t, sessionFile, "tui", false);
		const child = loadChild(t, { sessionFile, parentInbox: inbox });
		const result = await drive(t, child.ask({}));

		assert.match(textOf(result), /^Accepted by parent/);
		const claimed = listClaimedLetters(inbox);
		assert.equal(claimed.length, 1);
		assert.equal(isClaimAccepted(claimed[0]), true);
		assert.equal(shownDetails(parent).length, 1);
	});

	void it("ask and end without a letter: a parent with no running process gets the question only in the outcome", async (t) => {
		const exit = mockExit(t);
		const tree = createTestDir();
		const child = loadChild(t, { env: { PI_SUBAGENT_PARENT_PID: exitedPid(), PI_SUBAGENT_TREE_DIR: tree } });

		const result = await drive(t, child.ask({}));

		assert.match(textOf(result), /^Your parent cannot answer while you run \(your parent has no running process\)\./);
		assert.equal(result.terminate, true);
		assert.deepEqual(listPendingLetters(child.parentInbox), [], "no letter is written");
		assert.equal(existsSync(join(child.parentInbox, "receipts")), false);
		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
		// The metadata log holds every message (ADR 0006): no letter, so no id; declined, as a receiver that cannot answer live.
		assert.partialDeepStrictEqual(readMessageLog(tree), [
			{ kind: "question", verdict: "declined", detail: "no running parent process", id: undefined },
		]);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(exit.mock.callCount(), 1);
	});

	// The brief's contract: a live parent that is busy (a compaction, or held letters) for longer than the receipt wait must not end its child.
	void it("live: a running parent that takes no letter within the wait keeps the question; the letter waits in its inbox", async (t) => {
		const exit = mockExit(t, ["setTimeout", "Date"]);
		const child = loadChild(t);

		const result = await drive(t, child.ask({}), undefined, 100);

		const text = textOf(result);
		assert.match(text, /^Queued for parent: no receipt yet\. Message id: m-[0-9a-f]{8}\. Your question is open/);
		assert.equal(result.terminate, undefined);
		assert.equal(listPendingLetters(child.parentInbox).length, 1, "the question waits for the parent");
		assert.equal(sidecar(child.sessionFile), undefined);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(exit.mock.callCount(), 0);
	});

	void it("a call stopped before the parent took the question takes it back: nothing is open and nothing is recorded", async (t) => {
		mockExit(t);
		const child = loadChild(t);
		const stop = new AbortController();
		let steps = 0;

		const result = await drive(t, child.ask({}, stop.signal), () => {
			steps += 1;

			if (steps === 3) stop.abort();
		});

		assert.equal(
			textOf(result),
			"Not sent: the call was stopped before your parent took the question, and it was taken back.",
		);
		assert.deepEqual(listPendingLetters(child.parentInbox), []);
		assert.equal(sidecar(child.sessionFile), undefined);

		// Nothing is open: the next question goes out.
		const next = await drive(t, child.ask({}), () => answerLetters(child.parentInbox, "accepted", "idle"));
		assert.match(textOf(next), /^Accepted by parent \(idle\)\./);
	});

	void it("a call stopped after the parent claimed the question keeps it open when the parent's late receipt accepts it", async (t) => {
		mockExit(t);
		const child = loadChild(t);
		const stop = new AbortController();
		let claimed: string | undefined;

		const result = await drive(t, child.ask({}, stop.signal), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (!claimed && name) {
				// The parent's receiver claims the letter; its receipt follows after the stop.
				claimed = claimLetter(child.parentInbox, name)?.id;
				stop.abort();

				return;
			}

			if (claimed && stop.signal.aborted)
				writeReceipt(child.parentInbox, { id: claimed, verdict: "accepted", detail: "idle" });
		});

		assert.match(
			textOf(result),
			new RegExp(`^Accepted by parent \\(idle\\)\\. Message id: ${claimed}\\. Your question is open`),
		);
		await assert.rejects(
			drive(t, child.ask({ message: "And the table name?" })),
			new RegExp(`^Error: Refused: your question ${claimed} to your parent is still open`),
		);
	});

	void it("one open question at a time: a second question is refused before writing, naming the open one", async (t) => {
		mockExit(t);
		const child = loadChild(t);
		const ids: string[] = [];
		await drive(t, child.ask({}), () => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")));
		const [id] = ids;

		await assert.rejects(
			drive(t, child.ask({ message: "Also: which table?" })),
			new RegExp(
				`^Error: Refused: your question ${id} to your parent is still open, and you can have one open question at a time\\.`,
			),
		);
		assert.deepEqual(listPendingLetters(child.parentInbox), [], "the second question is never written");
		assert.equal(sidecar(child.sessionFile), undefined);
	});

	void it("a question whose letter cannot be written leaves nothing open", async (t) => {
		mockExit(t);
		// A parent inbox below a regular file: writing the letter fails with ENOTDIR.
		const blocker = join(createTestDir(), "not-a-folder");
		writeFileSync(blocker, "");
		const child = loadChild(t, { parentInbox: join(blocker, "parent.jsonl.inbox") });

		await assert.rejects(drive(t, child.ask({})), { code: "ENOTDIR" });
		// The failed call withdrew its reservation: the next question fails the same way, not as a second open question.
		await assert.rejects(drive(t, child.ask({})), { code: "ENOTDIR" });
		assert.equal(sidecar(child.sessionFile), undefined);
	});

	// A failed receipt read after the letter went out: whether the question is still the child's decides what happens.
	void it("a receipt that cannot be read while the question is still pending: the letter is taken back and nothing stays open", async (t) => {
		mockExit(t);
		const child = loadChild(t);

		const call = drive(t, child.ask({}), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (name) writeUnreadableReceipt(child.parentInbox, letterIdOf(name));
		});

		await assert.rejects(call, SyntaxError, "the original error surfaces");
		assert.deepEqual(listPendingLetters(child.parentInbox), [], "the unsent question was taken back");
		const next = await drive(t, child.ask({}), () => answerLetters(child.parentInbox, "accepted", "idle"));
		assert.match(textOf(next), /^Accepted by parent/, "nothing was left open");
	});

	void it("a receipt that cannot be read after the parent took the question: the question stays open and no second one goes out", async (t) => {
		mockExit(t);
		const child = loadChild(t);
		let claimed: string | undefined;

		const call = drive(t, child.ask({}), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (!name) return;
			claimed = claimLetter(child.parentInbox, name)?.id;
			writeUnreadableReceipt(child.parentInbox, claimed ?? "");
		});

		await assert.rejects(call, SyntaxError, "the original error surfaces");
		await assert.rejects(
			drive(t, child.ask({ message: "And the table name?" })),
			new RegExp(`^Error: Refused: your question ${claimed} to your parent is still open`),
		);
		assert.deepEqual(listPendingLetters(child.parentInbox), [], "no second question was written");
	});

	void it("a late receipt that cannot be read after a stop: the parent holds the question, so it stays open and no second one goes out", async (t) => {
		mockExit(t);
		const child = loadChild(t);
		const stop = new AbortController();
		let claimed: string | undefined;

		const call = drive(t, child.ask({}, stop.signal), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (!claimed && name) {
				// The parent's receiver claims the letter; the call is stopped before its receipt comes.
				claimed = claimLetter(child.parentInbox, name)?.id;
				stop.abort();

				return;
			}

			// The late receipt the stopped call waits for cannot be read.
			if (claimed && stop.signal.aborted) writeUnreadableReceipt(child.parentInbox, claimed);
		});

		await assert.rejects(call, SyntaxError, "the original error surfaces");
		await assert.rejects(
			drive(t, child.ask({ message: "And the table name?" })),
			new RegExp(`^Error: Refused: your question ${claimed} to your parent is still open`),
		);
		assert.deepEqual(listPendingLetters(child.parentInbox), [], "no second question was written");
	});

	void it("a receipt that cannot be read and a letter that cannot be taken back: the question stays open, the receipt error surfaces with the withdrawal error", async (t) => {
		mockExit(t);
		const child = loadChild(t);
		let id: string | undefined;
		t.after(() => chmodSync(child.parentInbox, 0o700));

		const call = drive(t, child.ask({}), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (id || !name) return;
			id = letterIdOf(name);
			writeUnreadableReceipt(child.parentInbox, id);
			// The inbox folder turns read-only: the rename that takes the letter back fails.
			chmodSync(child.parentInbox, 0o500);
		});

		const failure = await call.then(
			() => undefined,
			(error: Error) => error,
		);

		assert.ok(failure instanceof SyntaxError, "the receipt error surfaces");
		assert.ok(failure.cause instanceof Error, "the withdrawal error is attached as its cause");
		assert.match(failure.cause.message, /^EACCES: permission denied, rename /);
		assert.deepEqual(listPendingLetters(child.parentInbox).map(letterIdOf), [id], "the question is still deliverable");
		await assert.rejects(
			drive(t, child.ask({ message: "And the table name?" })),
			new RegExp(`^Error: Refused: your question ${id} to your parent is still open`),
		);
	});

	void it("a question the parent drops opens nothing and records nothing", async (t) => {
		mockExit(t);
		const tree = createTestDir();
		const child = loadChild(t, { env: { PI_SUBAGENT_TREE_DIR: tree } });

		const result = await drive(t, child.ask({}), () =>
			answerLetters(child.parentInbox, "dropped", "the wake budget (4 per task) is spent"),
		);

		assert.equal(
			textOf(result).replace(/m-[0-9a-f]{8}/, "m-id"),
			"Dropped by parent: the wake budget (4 per task) is spent.",
		);
		assert.equal(result.terminate, undefined);
		assert.equal(sidecar(child.sessionFile), undefined);
		const next = await drive(t, child.ask({}), () => answerLetters(child.parentInbox, "accepted", "idle"));
		assert.match(textOf(next), /^Accepted by parent/, "nothing was open");
		// Both letters are in the metadata log with the verdicts of their receipts.
		const log = readMessageLog(tree);
		assert.partialDeepStrictEqual(log, [
			{ kind: "question", verdict: "dropped" },
			{ kind: "question", verdict: "accepted" },
		]);
		assert.equal(log.length, 2);
		assert.ok(log.every((entry) => entry.id?.startsWith("m-") && entry.detail === undefined));
	});

	void it("a question to any member but the parent is refused before writing; nothing is recorded and no run ends", async (t) => {
		const exit = mockExit(t);
		// The main extension in the same process publishes the children this child launched.
		const main = new ExtensionRecorder();
		const sessionFile = childSessionFile();
		registerParentMessaging(main.api, () => true, { PI_SUBAGENT_SESSION: sessionFile });
		const grandchildSession = join(createTestDir(), "fixer.jsonl");
		runningSubagents.set("g1", {
			id: "g1",
			name: "fixer",
			task: "t",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: 0,
			sessionFile: grandchildSession,
		});
		const child = loadChild(t, { sessionFile, env: { PI_DENY_TOOLS: "" } });

		await assert.rejects(
			drive(t, child.ask({ to: "fixer" })),
			/^Error: Refused: a question goes only from a child to its own parent\. Use kind "request" to ask for an answer\.$/,
		);
		assert.deepEqual(listPendingLetters(inboxPathForSession(grandchildSession)), []);
		assert.equal(sidecar(child.sessionFile), undefined);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(exit.mock.callCount(), 0);

		// Nothing is open after the refusal: a question to the parent still goes out.
		const next = await drive(t, child.ask({}), () => answerLetters(child.parentInbox, "accepted", "idle"));
		assert.match(textOf(next), /^Accepted by parent/);
	});

	void it("the top-level session has no parent: its question to a child is refused before writing", async () => {
		const top = new ExtensionRecorder();
		registerParentMessaging(top.api, () => true, {});
		const childSession = join(createTestDir(), "fixer.jsonl");
		runningSubagents.set("c9", {
			id: "c9",
			name: "fixer",
			task: "t",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: 0,
			sessionFile: childSession,
		});
		const tool = top.tools.get("subagent_message");
		assert.ok(tool);

		await assert.rejects(
			tool.execute("call", { to: "fixer", message: QUESTION, kind: "question" }, undefined, undefined, toolContext()),
			/^Error: Refused: a question goes only from a child to its own parent\. Use kind "request" to ask for an answer\.$/,
		);
		assert.deepEqual(listPendingLetters(inboxPathForSession(childSession)), []);
	});
});
