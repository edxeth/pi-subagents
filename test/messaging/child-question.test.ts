import { SessionManager } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { TestContext } from "node:test";
import { join } from "node:path";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { openQuestion, settlementOf } from "../../src/messaging/questions/open-question.ts";
import { openParentInbox } from "../../src/messaging/parent-inbox.ts";
import { runningSubagents } from "../../src/child-run/state.ts";
import {
	claimLetter,
	inboxPathForSession,
	isClaimAccepted,
	listClaimedLetters,
	listPendingLetters,
	markClaimAccepted,
	takeReceipt,
	writeReceipt,
} from "../../src/messaging/inbox.ts";
import { readMessageLog } from "../../src/messaging/tree/tree-directory.ts";
import { registerParentMessaging } from "../../src/messaging/tool/parent-messaging.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	answerLetters,
	childSessionFile,
	drive,
	exitedPid,
	loadChild,
	mockForcedExitTimer,
	PAST_FORCED_EXIT_MS,
	QUESTION,
	sidecar,
	textOf,
} from "../support/child-question.ts";
import { afterEach, assert, createTestDir, describe, it } from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../support/extension-events.ts";
import { resetRuntimeSlots } from "../support/runtime-slots.ts";

function newParentSession() {
	const dir = createTestDir();

	return SessionManager.create(dir, dir);
}

function crashParentProcess() {
	globalThis.piSubagentsMessageReceiverV1?.active?.close();
	resetRuntimeSlots("messageReceiver");
	resetRuntimeSlots("parentInbox");
}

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

	if (awaited) launch.resultOwner = { kind: "wait", ownerId: "wait:1" };

	runningSubagents.set("c1", launch);
	const inbox = inboxPathForSession(sessionManager.getSessionFile() ?? "");
	const startReceiver = () => assert.equal(openParentInbox(sessionManager.getSessionFile(), {}), inbox);

	if (!deferReceiver) startReceiver();
	t.after(() => parent.emit(sessionShutdownEvent(), ctx));

	return { parent, inbox, startReceiver };
}

function letterIdOf(fileName: string) {
	return fileName.replace(/^.*-(m-[0-9a-f]{8})\.json$/, "$1");
}

function writeUnreadableReceipt(inbox: string, id: string) {
	mkdirSync(join(inbox, "receipts"), { recursive: true });
	writeFileSync(join(inbox, "receipts", `${id}.json`), "{ not json");
}

const LATE_RECEIPT_POLL_MS = 250;

const LATE_RECEIPT_POLLS = 3;

async function pollRounds(t: TestContext, rounds: number) {
	for (let round = 0; round < rounds; round += 1) {
		t.mock.timers.tick(LATE_RECEIPT_POLL_MS);
		// oxlint-disable-next-line no-await-in-loop -- each round lets the poll's read finish before the next tick
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function waitForCall(spy: { mock: { callCount(): number } }) {
	return new Promise<void>((resolve) => {
		const check = () => (spy.mock.callCount() > 0 ? resolve() : setImmediate(check));
		check();
	});
}

function shownDetails(parent: ExtensionRecorder) {
	return parent.sentMessages.map(({ message }) => message.details);
}

afterEach(() => {
	runningSubagents.clear();
});

void describe("a child's question to its own parent (ADR 0006, Questions)", () => {
	void it("live: a parent that can answer while the child runs holds the question open, and the run goes on", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t);

		const result = await drive(t, child.ask({}), () =>
			answerLetters(child.parentInbox, "accepted", "idle; this request starts a turn"),
		);

		const text = textOf(result);
		assert.match(text, /^Accepted by parent \(idle; this request starts a turn\)\. Message id: (m-[0-9a-f]{8})\. /);
		assert.match(text, /Your question is open: keep working on what does not need the answer/);
		assert.deepEqual(result.details, {
			verdict: "accepted",
			messageId: /Message id: (m-[0-9a-f]{8})/.exec(text)?.[1],
			to: "parent",
			kind: "question",
			state: "idle; this request starts a turn",
		});
		assert.equal(result.terminate, undefined, "a live question does not end the turn");
		assert.equal(sidecar(child.sessionFile), undefined, "no outcome is recorded");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(child.exit.mock.callCount(), 0);
	});

	void it("live: a parent inside a tool call accepts the question, and the child is told it reads it only after that tool batch", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t);

		const result = await drive(t, child.ask({}), () =>
			answerLetters(child.parentInbox, "accepted", "running bash for 3m 12s"),
		);

		const text = textOf(result);
		assert.match(
			text,
			/^Accepted by parent \(running bash for 3m 12s\)\. Message id: m-[0-9a-f]{8}\. Your parent accepted it while running a tool and reads it only when that tool batch finishes\. Your question is open: keep working on what does not need the answer/,
		);
		assert.equal(result.terminate, undefined, "a live question does not end the turn");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.exit.mock.callCount(), 0);
	});

	void it("ask and end: a parent in a sync wait for this child declines it unshown, and the run ends at once as needs input", async (t) => {
		mockForcedExitTimer(t);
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
			child.exit.mock.calls.map((call) => call.arguments),
			[[0]],
			"the forced exit ends a model that keeps calling tools",
		);
	});

	void it("live: a print-mode parent with the durable turn holds the question of a child it runs, and the run goes on", async (t) => {
		mockForcedExitTimer(t);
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
		assert.equal(child.exit.mock.callCount(), 0);
	});

	void it("ask and end: a print-mode parent without the durable turn (PI_SUBAGENT_DISABLE_DURABLE_TURN=1) declines it, also when it does not wait for this child", async (t) => {
		mockForcedExitTimer(t);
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
			mockForcedExitTimer(t, ["setTimeout", "Date"]);

			if (mode === "print") process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
			const sessionFile = childSessionFile();
			const { parent, inbox, startReceiver } = realParent(t, sessionFile, mode, awaited, true);
			const child = loadChild(t, { sessionFile, parentInbox: inbox });
			let crashed = false;

			const result = await drive(t, child.ask({}), () => {
				const [name] = listPendingLetters(inbox);

				if (crashed || !name) return;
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
		mockForcedExitTimer(t, ["setTimeout", "Date"]);
		const sessionFile = childSessionFile();
		const { parent, inbox, startReceiver } = realParent(t, sessionFile, "print", false, true);
		const child = loadChild(t, { sessionFile, parentInbox: inbox });
		let id: string | undefined;

		const result = await drive(t, child.ask({}), () => {
			const [name] = listPendingLetters(inbox);
			const claimed = !id && name ? claimLetter(inbox, name) : undefined;

			if (!claimed) return;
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
		mockForcedExitTimer(t, ["setTimeout", "Date"]);
		const sessionFile = childSessionFile();
		const session = newParentSession();
		const first = realParent(t, sessionFile, "tui", false, true, session);
		const child = loadChild(t, { sessionFile, parentInbox: first.inbox });
		let crashed = false;

		const result = await drive(t, child.ask({}), () => {
			const [name] = listPendingLetters(first.inbox);

			if (crashed || !name) return;
			assert.ok(claimLetter(first.inbox, name));
			crashed = true;
			first.startReceiver();
		});

		assert.match(textOf(result), /^Queued for parent: no receipt yet\..*Your question is open/);
		assert.equal(shownDetails(first.parent).length, 1, "the live parent shows the recovered question");
		const [claimed] = listClaimedLetters(first.inbox);
		assert.ok(claimed);
		assert.equal(isClaimAccepted(claimed), true, "the live decision is recorded on the claim");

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
		mockForcedExitTimer(t, ["setTimeout", "Date"]);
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
		mockForcedExitTimer(t);
		const tree = createTestDir();
		const child = loadChild(t, { env: { PI_SUBAGENT_PARENT_PID: exitedPid(), PI_SUBAGENT_TREE_DIR: tree } });

		const result = await drive(t, child.ask({}));

		assert.match(textOf(result), /^Your parent cannot answer while you run \(your parent has no running process\)\./);
		assert.equal(result.terminate, true);
		assert.deepEqual(listPendingLetters(child.parentInbox), [], "no letter is written");
		assert.equal(existsSync(join(child.parentInbox, "receipts")), false);
		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
		assert.partialDeepStrictEqual(readMessageLog(tree), [
			{ kind: "question", verdict: "declined", detail: "no running parent process", id: undefined },
		]);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.exit.mock.callCount(), 1);
	});

	void it("live: a running parent that takes no letter within the wait keeps the question; the letter waits in its inbox", async (t) => {
		mockForcedExitTimer(t, ["setTimeout", "Date"]);
		const child = loadChild(t);

		const result = await drive(t, child.ask({}), undefined, 100);

		const text = textOf(result);
		assert.match(text, /^Queued for parent: no receipt yet\. Message id: m-[0-9a-f]{8}\. Your question is open/);
		assert.equal(result.terminate, undefined);
		assert.equal(listPendingLetters(child.parentInbox).length, 1, "the question waits for the parent");
		assert.equal(sidecar(child.sessionFile), undefined);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(child.exit.mock.callCount(), 0);
	});

	void it("a call stopped before the parent took the question takes it back: nothing is open and nothing is recorded", async (t) => {
		mockForcedExitTimer(t);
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

		const next = await drive(t, child.ask({}), () => answerLetters(child.parentInbox, "accepted", "idle"));
		assert.match(textOf(next), /^Accepted by parent \(idle\)\./);
	});

	void it("a call stopped after the parent claimed the question keeps it open when the parent's late receipt accepts it", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t);
		const stop = new AbortController();
		let claimed: string | undefined;

		const result = await drive(t, child.ask({}, stop.signal), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (!claimed && name) {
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

	void it("a call stopped after the parent claimed the question records a late drop, and ends no run", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t);
		const stop = new AbortController();
		let claimed: string | undefined;

		const result = await drive(t, child.ask({}, stop.signal), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (!claimed && name) {
				claimed = claimLetter(child.parentInbox, name)?.id;
				stop.abort();

				return;
			}

			if (claimed && stop.signal.aborted) {
				writeReceipt(child.parentInbox, {
					id: claimed,
					verdict: "dropped",
					detail: "its reply_to is not a message id",
				});
			}
		});

		assert.equal(textOf(result), "Dropped by parent: its reply_to is not a message id.");
		assert.equal(result.terminate, undefined);
		assert.equal(sidecar(child.sessionFile), undefined, "no outcome is recorded");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.exit.mock.callCount(), 0);
		const next = await drive(t, child.ask({}), () => answerLetters(child.parentInbox, "accepted", "idle"));
		assert.match(textOf(next), /^Accepted by parent/, "nothing stayed open");
	});

	for (const [label, receipt, expected] of [
		[
			"a drop",
			{ verdict: "dropped" as const, detail: "its reply_to is not a message id" },
			"Dropped by parent: its reply_to is not a message id.",
		],
		[
			"a decline",
			{ verdict: "declined" as const, detail: "your parent waits for your result" },
			"Not sent: the call was stopped, and your parent declined the question (your parent waits for your result).",
		],
	] as const) {
		void it(`a stop that comes with ${label} in the same receipt poll wins: the drop is recorded and no run ends`, async (t) => {
			mockForcedExitTimer(t);
			const child = loadChild(t);
			const stop = new AbortController();
			let done = false;

			const result = await drive(t, child.ask({}, stop.signal), () => {
				const [name] = listPendingLetters(child.parentInbox);
				const claimed = !done && name ? claimLetter(child.parentInbox, name) : undefined;

				if (!claimed) return;
				writeReceipt(child.parentInbox, { id: claimed.id, ...receipt });
				stop.abort();
				done = true;
			});

			assert.equal(textOf(result), expected);
			assert.equal(result.terminate, undefined);
			assert.equal(sidecar(child.sessionFile), undefined, "no outcome is recorded");
			t.mock.timers.tick(PAST_FORCED_EXIT_MS);
			assert.equal(child.exit.mock.callCount(), 0);
		});
	}

	void it("a late decline ends a queued question's run as needs input while the child keeps working", async (t) => {
		mockForcedExitTimer(t, ["setTimeout", "Date"]);
		const child = loadChild(t);

		const queued = await drive(t, child.ask({}));
		assert.match(textOf(queued), /^Queued for parent: no receipt yet\./);

		answerLetters(child.parentInbox, "declined", "your parent waits for your result");
		const until = performance.now() + 3000;

		while (sidecar(child.sessionFile) === undefined && performance.now() < until) {
			// oxlint-disable-next-line no-await-in-loop -- The late-receipt watch polls on a real interval; only setTimeout is mocked here
			await new Promise((resolve) => setImmediate(resolve));
		}

		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
		t.mock.timers.tick(0);
		assert.equal(child.shutdowns(), 1, "the session is asked to shut down");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.deepEqual(
			child.exit.mock.calls.map((call) => call.arguments),
			[[0]],
			"the forced exit ends the run",
		);
	});

	void it("a parent that exits while the send waits for a receipt: the letter is taken back, and the run ends as needs input", async (t) => {
		mockForcedExitTimer(t, ["setTimeout", "Date"]);
		const tree = createTestDir();
		const parentProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => parentProcess.kill("SIGKILL"));

		const child = loadChild(t, {
			env: { PI_SUBAGENT_PARENT_PID: String(parentProcess.pid), PI_SUBAGENT_TREE_DIR: tree },
		});

		const pending = child.ask({});
		t.mock.timers.tick(500);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(listPendingLetters(child.parentInbox).length, 1, "the letter is out");
		parentProcess.kill("SIGKILL");
		await once(parentProcess, "exit");
		const result = await drive(t, pending);

		assert.match(textOf(result), /^Your parent cannot answer while you run \(your parent has no running process\)\./);
		assert.equal(result.terminate, true);
		assert.deepEqual(listPendingLetters(child.parentInbox), [], "the letter was taken back");
		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
		assert.partialDeepStrictEqual(readMessageLog(tree), [
			{ kind: "question", verdict: "declined", detail: "no running parent process", id: undefined },
		]);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.exit.mock.callCount(), 1);
	});

	void it("a stopped call that returned queued records a later decline, and ends no run", async (t) => {
		mockForcedExitTimer(t, ["setTimeout", "Date"]);
		const child = loadChild(t);
		const stop = new AbortController();
		let id: string | undefined;

		const result = await drive(t, child.ask({}, stop.signal), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (id || !name) return;
			id = claimLetter(child.parentInbox, name)?.id;
			stop.abort();
		});

		assert.match(textOf(result), /^Queued for parent: no receipt yet\./);
		writeReceipt(child.parentInbox, {
			id: id ?? "",
			verdict: "declined",
			detail: "your parent waits for your result",
		});
		const until = performance.now() + 3000;

		while (openQuestion() !== undefined && performance.now() < until) {
			// oxlint-disable-next-line no-await-in-loop
			await new Promise((resolve) => setImmediate(resolve));
		}

		assert.equal(openQuestion(), undefined, "the decline withdrew the question");
		const settlement = settlementOf(id ?? "");
		assert.match(
			settlement?.as === "withdrawn" ? (settlement.reason ?? "") : "",
			/^Not sent: the call was stopped, and your parent declined the question/,
		);
		assert.equal(sidecar(child.sessionFile), undefined, "no outcome is recorded");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(child.exit.mock.callCount(), 0);
	});

	void it("a late receipt that cannot be read leaves the queued question open and stops the watch", async (t) => {
		mockForcedExitTimer(t, ["setTimeout", "setInterval", "Date"]);
		const errors = t.mock.method(console, "error");
		const child = loadChild(t);

		const queued = await drive(t, child.ask({}));
		const id = /Message id: (m-[0-9a-f]{8})\./.exec(textOf(queued))?.[1] ?? "";
		assert.match(textOf(queued), /^Queued for parent: no receipt yet\./);
		writeUnreadableReceipt(child.parentInbox, id);

		await drive(t, waitForCall(errors), () => {}, LATE_RECEIPT_POLL_MS);
		await pollRounds(t, LATE_RECEIPT_POLLS);
		assert.equal(errors.mock.callCount(), 1, "the failure is reported once");
		assert.match(String(errors.mock.calls[0]?.arguments[0]), new RegExp(`late receipt of question ${id} failed`));
		assert.equal(openQuestion()?.id, id, "the question stays open, as after an unreadable receipt at the send");
		writeReceipt(child.parentInbox, { id, verdict: "declined", detail: "your parent waits for your result" });
		await pollRounds(t, LATE_RECEIPT_POLLS);
		assert.equal(sidecar(child.sessionFile), undefined, "no outcome is made up");
		assert.equal(openQuestion()?.id, id);
	});

	void it("one open question at a time: a second question is refused before writing, naming the open one", async (t) => {
		mockForcedExitTimer(t);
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
		mockForcedExitTimer(t);
		const blocker = join(createTestDir(), "not-a-folder");
		writeFileSync(blocker, "");
		const child = loadChild(t, { parentInbox: join(blocker, "parent.jsonl.inbox") });

		await assert.rejects(drive(t, child.ask({})), { code: "ENOTDIR" });
		await assert.rejects(drive(t, child.ask({})), { code: "ENOTDIR" });
		assert.equal(sidecar(child.sessionFile), undefined);
	});

	void it("a receipt that cannot be read while the question is still pending: the letter is taken back and nothing stays open", async (t) => {
		mockForcedExitTimer(t);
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
		mockForcedExitTimer(t);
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
		mockForcedExitTimer(t);
		const child = loadChild(t);
		const stop = new AbortController();
		let claimed: string | undefined;

		const call = drive(t, child.ask({}, stop.signal), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (!claimed && name) {
				claimed = claimLetter(child.parentInbox, name)?.id;
				stop.abort();

				return;
			}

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
		mockForcedExitTimer(t);
		const child = loadChild(t);
		let id: string | undefined;
		t.after(() => chmodSync(child.parentInbox, 0o700));

		const call = drive(t, child.ask({}), () => {
			const [name] = listPendingLetters(child.parentInbox);

			if (id || !name) return;
			id = letterIdOf(name);
			writeUnreadableReceipt(child.parentInbox, id);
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
		mockForcedExitTimer(t);
		const tree = createTestDir();
		const child = loadChild(t, { env: { PI_SUBAGENT_TREE_DIR: tree } });

		const result = await drive(t, child.ask({}), () =>
			answerLetters(child.parentInbox, "dropped", "its message-from rule (parent) does not allow its child"),
		);

		assert.equal(
			textOf(result).replace(/m-[0-9a-f]{8}/, "m-id"),
			"Dropped by parent: its message-from rule (parent) does not allow its child.",
		);
		assert.equal(result.terminate, undefined);
		assert.equal(sidecar(child.sessionFile), undefined);
		const next = await drive(t, child.ask({}), () => answerLetters(child.parentInbox, "accepted", "idle"));
		assert.match(textOf(next), /^Accepted by parent/, "nothing was open");
		const log = readMessageLog(tree);
		assert.partialDeepStrictEqual(log, [
			{ kind: "question", verdict: "dropped" },
			{ kind: "question", verdict: "accepted" },
		]);
		assert.equal(log.length, 2);
		assert.ok(log.every((entry) => entry.id?.startsWith("m-") && entry.detail === undefined));
	});

	void it("a question to any member but the parent is refused before writing; nothing is recorded and no run ends", async (t) => {
		mockForcedExitTimer(t);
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
		assert.equal(child.exit.mock.callCount(), 0);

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
