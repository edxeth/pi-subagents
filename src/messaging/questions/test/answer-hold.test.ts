import { spawn } from "node:child_process";
import { once } from "node:events";
import type { TestContext } from "node:test";
import type { TerminalInputHandler } from "@earendil-works/pi-coding-agent";
import { publishLetter } from "../../message-sender.ts";
import { awaitedQuestionId, noteShownLetter, openQuestion, wakesAnswerWait } from "../open-question.ts";
import { createLetterId, inboxPathForSession, takeReceipt } from "../../inbox.ts";
import { isEscapeKey } from "../answer-hold.ts";
import { readAnswerWaitSidecar } from "../answer-wait-sidecar.ts";
import {
	answerLetters,
	type Child,
	type ChildEnv,
	loadChild,
	QUESTION,
	sidecar,
} from "../../../../test/support/child-question.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { commandContext, extensionContext, recordingUi } from "../../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { subagentDoneExtension } from "../../../../test/support/project.ts";
import { assistantMessage } from "../../../../test/support/agent-loop-messages.ts";
import {
	agentEndEvent,
	agentStartEvent,
	inputEvent,
	messageEndEvent,
	sessionShutdownEvent,
} from "../../../../test/support/extension-events.ts";
import { publishRunningSubagentCount } from "../../../child-run/nested-lifecycle.ts";

const DEADLINE_SECONDS = 60;

const PRESENCE_POLL_MS = 2000;

const ANSWER_WAIT_LIMIT_MS = 5000;

const INTERACTIVE_AUTO_EXIT = {
	PI_SUBAGENT_SURFACE: "pane-1",
	PI_SUBAGENT_AUTO_EXIT: "1",
	PI_SUBAGENT_REPLY_DEADLINE: String(DEADLINE_SECONDS),
};

const REPORT = "The tables are imported; the schema table waits for the answer.";

function answerLetter(id: string) {
	return { id: "m-1a2b3c4d", kind: "note", replyTo: id, from: { name: "root", agent: "" } };
}

interface Runtime {
	recorder: ExtensionRecorder;
	ctx: ReturnType<typeof extensionContext>;
	shutdowns(): number;
	input(): TerminalInputHandler | undefined;
}

interface Pane extends Runtime {
	child: Child;
	id: string;
}

function paneRuntime(recorder: ExtensionRecorder) {
	let shutdowns = 0;
	let listener: TerminalInputHandler | undefined;

	const ui = recordingUi({
		onTerminalInput: (handler) => {
			listener = handler;

			return () => {
				listener = undefined;
			};
		},
	});

	const ctx = extensionContext({ ui, shutdown: () => (shutdowns += 1) });

	return { recorder, ctx, shutdowns: () => shutdowns, input: () => listener };
}

function reload(t: TestContext, pane: Pane, between: () => void = () => undefined) {
	pane.recorder.emit({ type: "session_shutdown", reason: "reload" }, pane.ctx);
	between();
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);
	const next = paneRuntime(recorder);
	recorder.emit({ type: "session_start", reason: "reload" }, next.ctx);
	t.after(() => recorder.emit({ type: "session_shutdown", reason: "quit" }, next.ctx));

	return next;
}

async function paneWithOpenQuestion(
	t: TestContext,
	env: ChildEnv = {},
	apis: Array<"setTimeout" | "setInterval" | "Date"> = ["setTimeout", "Date"],
) {
	const child = loadChild(t, { env: { ...INTERACTIVE_AUTO_EXIT, ...env } });
	const ids: string[] = [];
	const parent = setInterval(() => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")), 5);

	try {
		await child.ask({});
	} finally {
		clearInterval(parent);
	}

	const runtime = paneRuntime(child.recorder);
	child.recorder.emit(agentStartEvent(), runtime.ctx);
	t.mock.timers.enable({ apis, now: Date.now() });

	return { ...runtime, child, id: ids[0] };
}

async function receivingPaneWithOpenQuestion(t: TestContext, env: ChildEnv = {}) {
	const child = loadChild(t, { env: { ...INTERACTIVE_AUTO_EXIT, ...env } });
	const runtime = paneRuntime(child.recorder);
	child.recorder.emit({ type: "session_start", reason: "startup" }, runtime.ctx);
	child.recorder.emit(agentStartEvent(), runtime.ctx);
	const ids: string[] = [];
	const parent = setInterval(() => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")), 5);

	try {
		await child.ask({});
	} finally {
		clearInterval(parent);
	}

	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

	return { ...runtime, child, id: ids[0] };
}

async function nthShown(runtime: Runtime, count: number) {
	const limit = performance.now() + ANSWER_WAIT_LIMIT_MS;

	while (runtime.recorder.sentMessages.length < count && performance.now() < limit) {
		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature; setTimeout is mocked here
		await new Promise((done) => setImmediate(done));
	}

	const shown = runtime.recorder.sentMessages[count - 1];
	assert.ok(shown, `the receiver showed letter ${count}`);

	return shown;
}

function publishLetterOf(pane: Pane, kind: "note" | "request", replyTo: string | undefined) {
	const id = createLetterId();
	const parent = { inbox: pane.child.parentInbox, name: "root", agent: "", cwd: "/repo" };
	publishLetter(
		{ label: "scout", inbox: inboxPathForSession(pane.child.sessionFile) },
		parent,
		{ kind, body: "Use schema v2.", replyTo },
		id,
	);

	return id;
}

function receiptOf(pane: Pane, id: string) {
	return takeReceipt(inboxPathForSession(pane.child.sessionFile), id)?.detail;
}

function endTurn(t: TestContext, pane: Runtime, text = REPORT) {
	const message = { ...assistantMessage("stop"), content: [{ type: "text" as const, text }] };
	pane.recorder.emit(messageEndEvent(message), pane.ctx);
	pane.recorder.emit(agentEndEvent([message]), pane.ctx);
	pane.recorder.emit({ type: "agent_settled", aborted: false }, pane.ctx);
	t.mock.timers.tick(1);
}

function lastStatus(pane: Runtime) {
	return pane.ctx.ui.statuses.at(-1)?.text;
}

function publishAnswer(pane: Pane, replyTo: string) {
	const id = createLetterId();
	const parent = { inbox: pane.child.parentInbox, name: "root", agent: "", cwd: "/repo" };
	publishLetter(
		{ label: "scout", inbox: inboxPathForSession(pane.child.sessionFile) },
		parent,
		{ kind: "note", body: "Use schema v2.", replyTo },
		id,
	);

	return id;
}

async function firstShown(runtime: Runtime) {
	const limit = performance.now() + ANSWER_WAIT_LIMIT_MS;

	while (runtime.recorder.sentMessages.length === 0 && performance.now() < limit) {
		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature; setTimeout is mocked here
		await new Promise((done) => setImmediate(done));
	}

	const shown = runtime.recorder.sentMessages[0];
	assert.ok(shown, "the receiver showed the letter");

	return shown;
}

void describe("an interactive auto-exit child waits for its answer (ticket 14)", () => {
	void it("stays open while its question is open; the answer wakes it, and its next end closes it", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);

		assert.equal(pane.shutdowns(), 0, "the pane stays open");
		assert.equal(sidecar(pane.child.sessionFile), undefined, "no outcome while it waits");
		assert.match(lastStatus(pane) ?? "", new RegExp(`Waiting for your parent's answer to ${pane.id}`));
		assert.equal(awaitedQuestionId(), pane.id, "the pane waits for the answer");
		assert.equal(
			wakesAnswerWait({ kind: "request", replyTo: pane.id }, "parent"),
			false,
			"the answer settles the wait",
		);
		assert.ok(wakesAnswerWait({ kind: "request", replyTo: pane.id }, "child"), "a child cannot answer");
		assert.ok(
			wakesAnswerWait({ kind: "request", replyTo: "m-00000000" }, "parent"),
			"another question's answer is none",
		);

		noteShownLetter(answerLetter(pane.id), "parent");
		pane.recorder.emit(agentStartEvent(), pane.ctx);
		assert.equal(lastStatus(pane), undefined, "the hold ended with the new run");
		endTurn(t, pane, "Imported with schema v2.");

		assert.equal(pane.shutdowns(), 1);
		assert.equal(sidecar(pane.child.sessionFile)?.type, "done");
	});

	void it("ends the run as needs input at the reply deadline, with the question and the last report", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		t.mock.timers.tick(1);

		assert.equal(pane.shutdowns(), 1);
		const outcome = sidecar(pane.child.sessionFile);
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, `${QUESTION}\n\nLast report before the run ended:\n${REPORT}`);
		assert.equal(openQuestion(), undefined, "the question ended with the run");
	});

	void it("ends the run as needs input when the parent's process exits during the hold", async (t) => {
		const parentProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => parentProcess.kill("SIGKILL"));

		const pane = await paneWithOpenQuestion(
			t,
			{
				...INTERACTIVE_AUTO_EXIT,
				PI_SUBAGENT_PARENT_PID: String(parentProcess.pid),
				PI_SUBAGENT_IDLE_TIMEOUT: "180",
				PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()),
			},
			["setTimeout", "setInterval", "Date"],
		);

		endTurn(t, pane);
		assert.match(lastStatus(pane) ?? "", /^Waiting for your parent's answer/);
		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile)?.questionId, pane.id, "the hold is declared");

		t.mock.timers.tick(PRESENCE_POLL_MS);
		parentProcess.kill("SIGKILL");
		await once(parentProcess, "exit");
		t.mock.timers.tick(PRESENCE_POLL_MS);
		assert.equal(pane.shutdowns(), 0, "one reading without the parent is not enough");
		t.mock.timers.tick(PRESENCE_POLL_MS);

		assert.equal(pane.shutdowns(), 1);
		assert.equal(lastStatus(pane), undefined, "the hold ended");
		assert.equal(
			readAnswerWaitSidecar(pane.child.sessionFile),
			undefined,
			"the parent-gone end withdrew the declaration",
		);
		const outcome = sidecar(pane.child.sessionFile);
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, `${QUESTION}\n\nLast report before the run ended:\n${REPORT}`);
		assert.equal(openQuestion(), undefined, "the question ended with the run");
	});

	void it("does not hold when the deadline already passed: the run ends as needs input at once", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		endTurn(t, pane);

		assert.equal(pane.shutdowns(), 1);
		assert.equal(sidecar(pane.child.sessionFile)?.type, "ping");
	});

	void it("the shown answer ends the hold: a run preparation that crosses the old deadline ends nothing", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		noteShownLetter(answerLetter(pane.id), "parent");

		assert.equal(lastStatus(pane), undefined, "the hold ended with the answer");
		assert.equal(pane.input(), undefined, "the hold stopped reading the terminal");
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		t.mock.timers.tick(1);
		assert.equal(pane.shutdowns(), 0, "the old deadline does not close the session");
		assert.equal(sidecar(pane.child.sessionFile), undefined);

		pane.recorder.emit(agentStartEvent(), pane.ctx);
		endTurn(t, pane, "Imported with schema v2.");
		assert.equal(pane.shutdowns(), 1);
		assert.equal(sidecar(pane.child.sessionFile)?.type, "done");
	});

	void it("a reload keeps the hold: the answer still wakes the child, and its next end closes it", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		const next = reload(t, pane);

		assert.equal(awaitedQuestionId(), pane.id, "the answer is still a wake");
		assert.match(lastStatus(next) ?? "", new RegExp(`Waiting for your parent's answer to ${pane.id}`));
		assert.ok(next.input(), "the new runtime reads the terminal");
		assert.equal(sidecar(pane.child.sessionFile), undefined, "a reload is not an end of the run");

		noteShownLetter(answerLetter(pane.id), "parent");
		next.recorder.emit(agentStartEvent(), next.ctx);
		endTurn(t, next, "Imported with schema v2.");
		assert.equal(next.shutdowns(), 1);
		assert.equal(pane.shutdowns(), 0, "the old runtime's context is never used again");
		assert.equal(sidecar(pane.child.sessionFile)?.type, "done");
	});

	void it("an answer that arrives during the reload waits for the restored hold and wakes the child", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		const answerId = createLetterId();
		const laterId = createLetterId();
		const inbox = inboxPathForSession(pane.child.sessionFile);
		const parent = { inbox: pane.child.parentInbox, name: "root", agent: "", cwd: "/repo" };

		const next = reload(t, pane, () => {
			publishLetter(
				{ label: "scout", inbox },
				parent,
				{ kind: "note", body: "Use schema v2.", replyTo: pane.id },
				answerId,
			);
			publishLetter(
				{ label: "scout", inbox },
				parent,
				{ kind: "note", body: "Keep the old table.", replyTo: undefined },
				laterId,
			);
		});

		const limit = performance.now() + ANSWER_WAIT_LIMIT_MS;

		while (next.recorder.sentMessages.length < 2 && performance.now() < limit) {
			// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature; setTimeout is mocked here
			await new Promise((done) => setImmediate(done));
		}

		const [answer, later] = next.recorder.sentMessages;
		assert.deepEqual(answer.message.details, {
			letterId: answerId,
			kind: "note",
			relation: "parent",
			from: { name: "root", agent: "" },
			replyTo: pane.id,
			deliveredAs: "request",
		});
		assert.deepEqual(answer.options, { deliverAs: "steer", triggerTurn: true }, "the answer wakes the child");
		assert.equal(
			JSON.stringify(later.message.details).includes(laterId),
			true,
			"the letter sent after it waits with it and comes after it",
		);
		assert.equal(
			takeReceipt(inbox, answerId)?.detail,
			`waiting for your answer to ${pane.id}; this reply ends its wait`,
		);
		assert.equal(openQuestion(), undefined, "it answers the question");
		next.recorder.emit(agentStartEvent(), next.ctx);
		endTurn(t, next, "Imported with schema v2.");
		assert.equal(next.shutdowns(), 1);
		assert.equal(sidecar(pane.child.sessionFile)?.type, "done");
	});

	void it("a reload keeps the original deadline: with no answer the run ends as needs input", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		t.mock.timers.tick((DEADLINE_SECONDS / 2) * 1000);
		const next = reload(t, pane);
		t.mock.timers.tick((DEADLINE_SECONDS / 2) * 1000);
		t.mock.timers.tick(1);

		assert.equal(next.shutdowns(), 1, "the deadline counts from the question, not from the reload");
		assert.equal(pane.shutdowns(), 0);
		const outcome = sidecar(pane.child.sessionFile);
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, `${QUESTION}\n\nLast report before the run ended:\n${REPORT}`);
	});

	void it("a reload does not restore a hold that an operator takeover released", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		pane.input()?.("\x1b");
		const next = reload(t, pane);

		assert.equal(awaitedQuestionId(), undefined);
		assert.equal(next.input(), undefined);
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		t.mock.timers.tick(1);
		assert.equal(next.shutdowns(), 0, "no automatic outcome");
	});

	void it("Escape during the hold is a takeover: no outcome at the deadline until /auto-exit re-arms it", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		const input = pane.input();
		assert.ok(input, "the hold reads the raw terminal input");
		assert.equal(input("\x1b"), undefined, "Pi keeps its own handling of the key");

		assert.equal(lastStatus(pane), "Auto-exit disabled — close manually or /auto-exit to re-enable");
		assert.equal(pane.input(), undefined, "the listener is gone with the hold");
		assert.equal(awaitedQuestionId(), undefined, "the hold is gone");
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		assert.equal(pane.shutdowns(), 0, "the operator holds the pane");
		assert.equal(sidecar(pane.child.sessionFile), undefined);

		const command = pane.child.recorder.commands.get("auto-exit");
		assert.ok(command);
		await command.handler("", commandContext());
		endTurn(t, pane);
		assert.equal(pane.shutdowns(), 1, "after /auto-exit the normal-end rules apply: the deadline has passed");
		assert.equal(sidecar(pane.child.sessionFile)?.type, "ping");
	});

	void it("Escape during the hold stops mail: the answer starts no turn, and its receipt names Escape and what helps", async (t) => {
		const pane = await receivingPaneWithOpenQuestion(t);
		endTurn(t, pane);
		pane.input()?.("\x1b");

		const answerId = publishLetterOf(pane, "note", pane.id);
		const shown = await nthShown(pane, 1);

		assert.deepEqual(shown.options, { triggerTurn: false }, "the operator stopped the session");
		assert.equal(
			receiptOf(pane, answerId),
			`recorded without a turn: the session was stopped with Escape, so this answer to ${pane.id} starts no turn; it goes on when someone types in its pane`,
		);
		assert.equal(openQuestion(), undefined, "the shown answer still answers the question");
	});

	void it("after Escape in the hold a request starts no turn either; operator input ends the stop, and the answer wakes the child", async (t) => {
		const pane = await receivingPaneWithOpenQuestion(t);
		endTurn(t, pane);
		pane.input()?.("\x1b");

		const requestId = publishLetterOf(pane, "request", undefined);
		assert.deepEqual((await nthShown(pane, 1)).options, { triggerTurn: false });
		assert.equal(receiptOf(pane, requestId), "recorded without a turn because the session was stopped");

		pane.recorder.emit(inputEvent(undefined), pane.ctx);
		const answerId = publishLetterOf(pane, "note", pane.id);
		assert.deepEqual((await nthShown(pane, 2)).options, { deliverAs: "steer", triggerTurn: true });
		assert.equal(receiptOf(pane, answerId), "idle; this note starts a turn");
	});

	void it("Escape in the hold, then /auto-exit: the stop ends, and the parent's answer wakes the re-armed child (review F15)", async (t) => {
		const pane = await receivingPaneWithOpenQuestion(t);
		endTurn(t, pane);
		pane.input()?.("\x1b");
		const command = pane.child.recorder.commands.get("auto-exit");
		assert.ok(command);
		await command.handler("", commandContext());

		const answerId = publishLetterOf(pane, "note", pane.id);
		assert.deepEqual((await nthShown(pane, 1)).options, { deliverAs: "steer", triggerTurn: true });
		assert.equal(receiptOf(pane, answerId), "idle; this note starts a turn");
	});

	void it("an operator who typed into the running child before it asked does not keep its note answer quiet (review F7)", async (t) => {
		const child = loadChild(t, { env: INTERACTIVE_AUTO_EXIT });
		const runtime = paneRuntime(child.recorder);
		child.recorder.emit({ type: "session_start", reason: "startup" }, runtime.ctx);
		child.recorder.emit(agentStartEvent(), runtime.ctx);
		child.recorder.emit(inputEvent("steer"), runtime.ctx);
		const ids: string[] = [];
		const parent = setInterval(() => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")), 5);

		try {
			await child.ask({});
		} finally {
			clearInterval(parent);
		}

		const pane = { ...runtime, child, id: ids[0] };
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		endTurn(t, pane);
		assert.equal(pane.input(), undefined, "the taken-over child holds no answer wait");

		const answerId = publishLetterOf(pane, "note", pane.id);
		assert.deepEqual((await nthShown(pane, 1)).options, { deliverAs: "steer", triggerTurn: true });
		assert.equal(receiptOf(pane, answerId), "idle; this note starts a turn");
	});

	void it("operator input during the hold is a takeover too", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		pane.recorder.emit(inputEvent(undefined), pane.ctx);
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);

		assert.equal(pane.shutdowns(), 0);
		assert.equal(sidecar(pane.child.sessionFile), undefined);
	});

	void it("declares the hold to the parent's idle clock, keeps it across a reload, and withdraws it with the hold", async (t) => {
		const runStartedAt = Date.now() - 5_000;

		const pane = await paneWithOpenQuestion(t, {
			PI_SUBAGENT_IDLE_TIMEOUT: "180",
			PI_SUBAGENT_TIMEOUT_STARTED_AT: String(runStartedAt),
		});

		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile), undefined, "an open question alone is no wait");

		endTurn(t, pane);
		const declared = readAnswerWaitSidecar(pane.child.sessionFile);
		assert.ok(declared, "the hold is declared");
		assert.equal(declared.questionId, pane.id);
		assert.equal(declared.runStartedAt, runStartedAt);
		assert.ok(
			declared.deadlineAt > Date.now() && declared.deadlineAt <= Date.now() + DEADLINE_SECONDS * 1000,
			"the declared deadline is the reply deadline",
		);

		reload(t, pane);
		assert.deepEqual(readAnswerWaitSidecar(pane.child.sessionFile), declared, "a reload keeps the declaration");

		noteShownLetter(answerLetter(pane.id), "parent");
		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile), undefined, "the answer withdraws it with the hold");
	});

	void it("holds for the answer while its own children still run: the wait is declared and shown, and the deadline still ends the run", async (t) => {
		const pane = await paneWithOpenQuestion(t, {
			PI_SUBAGENT_IDLE_TIMEOUT: "45",
			PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()),
		});

		publishRunningSubagentCount(() => 1);
		t.after(() => publishRunningSubagentCount(() => 0));
		endTurn(t, pane);

		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile)?.questionId, pane.id, "the hold is declared");
		assert.match(lastStatus(pane) ?? "", new RegExp(`Waiting for your parent's answer to ${pane.id}`));
		assert.equal(pane.shutdowns(), 0, "the pane stays open");

		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		t.mock.timers.tick(1);

		assert.equal(pane.shutdowns(), 1);
		assert.equal(sidecar(pane.child.sessionFile)?.type, "ping", "the run ends as needs input");
	});

	void it("a takeover withdraws the declared hold: the operator, not the parent, holds the pane now", async (t) => {
		const pane = await paneWithOpenQuestion(t, {
			PI_SUBAGENT_IDLE_TIMEOUT: "180",
			PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()),
		});

		endTurn(t, pane);
		assert.ok(readAnswerWaitSidecar(pane.child.sessionFile));

		pane.input()?.("\x1b");
		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile), undefined);
	});

	void it("other keys do not end the hold", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		pane.input()?.("a");
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		t.mock.timers.tick(1);

		assert.equal(pane.shutdowns(), 1, "the deadline still ends the run");
	});
});

void describe("isEscapeKey", () => {
	void it("matches a plain Escape in the legacy, kitty and modifyOtherKeys encodings, and nothing else", () => {
		for (const escape of ["\x1b", "\x1b[27u", "\x1b[27;1u", "\x1b[27;1:1u", "\x1b[27;65u", "\x1b[27;1;27~"]) {
			assert.ok(isEscapeKey(escape), JSON.stringify(escape));
		}

		for (const other of ["a", "\x1b[A", "\x1b[27;5u", "\x1b[27;3u", "\x1b[13u", "\x1b\x1b", "\x1b[27;1:3u"]) {
			assert.equal(isEscapeKey(other), false, JSON.stringify(other));
		}
	});
});

async function realWaitUntil(done: () => boolean, ms: number, what: string) {
	const until = performance.now() + ms;

	while (!done()) {
		if (performance.now() > until) throw new Error(`Timed out waiting for ${what}`);
		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature
		await new Promise((resolve) => setImmediate(resolve));
	}
}

async function paneWithQueuedQuestion(t: TestContext) {
	const child = loadChild(t, { env: INTERACTIVE_AUTO_EXIT });
	const result = await child.ask({});
	const id = /Message id: (m-[0-9a-f]{8})\./.exec(result.content.map((block) => block.text ?? "").join(""))?.[1];
	assert.ok(id, "the question went out queued");
	const runtime = paneRuntime(child.recorder);
	child.recorder.emit(agentStartEvent(), runtime.ctx);
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

	return { ...runtime, child, id };
}

void describe("an interactive auto-exit child holding for a queued question reads its late receipt", () => {
	void it("a late decline ends the held pane as needs input", async (t) => {
		const pane = await paneWithQueuedQuestion(t);
		endTurn(t, pane);
		assert.match(lastStatus(pane) ?? "", new RegExp(`Waiting for your parent's answer to ${pane.id}`));

		answerLetters(pane.child.parentInbox, "declined", "your parent waits for your result");
		await realWaitUntil(() => sidecar(pane.child.sessionFile) !== undefined, 3000, "the outcome");

		assert.deepEqual(sidecar(pane.child.sessionFile), {
			type: "ping",
			name: "scout",
			message: QUESTION,
			outputTokens: 0,
		});
		t.mock.timers.tick(1);
		assert.equal(pane.child.shutdowns(), 1, "the session is asked to shut down");
	});

	void it("a late plain drop ends the hold, and the run ends as at a normal end", async (t) => {
		const pane = await paneWithQueuedQuestion(t);
		endTurn(t, pane);

		answerLetters(pane.child.parentInbox, "dropped", "its reply_to is not a message id");
		await realWaitUntil(() => sidecar(pane.child.sessionFile) !== undefined, 3000, "the outcome");

		assert.equal(sidecar(pane.child.sessionFile)?.type, "done", "no question is open, so the run completes");
		t.mock.timers.tick(1);
		assert.equal(pane.shutdowns(), 1, "the pane closes");
		assert.equal(openQuestion(), undefined);
	});
});

void describe("an interactive auto-exit child with its own children still running settles its open question", () => {
	void it("a late drop of the queued question leaves the pane open until its own child reports", async (t) => {
		const pane = await paneWithQueuedQuestion(t);

		publishRunningSubagentCount(() => 1);
		t.after(() => publishRunningSubagentCount(() => 0));
		endTurn(t, pane);
		assert.match(lastStatus(pane) ?? "", /^Waiting for your parent's answer/);

		answerLetters(pane.child.parentInbox, "dropped", "its reply_to is not a message id");
		await realWaitUntil(() => openQuestion() === undefined, 3000, "the late drop");
		t.mock.timers.tick(1);

		assert.equal(sidecar(pane.child.sessionFile), undefined, "no outcome while its own child runs");
		assert.equal(pane.shutdowns(), 0, "the pane stays open");
	});

	void it("a normal end after the reply deadline ends the run as needs input, though its own child still runs", async (t) => {
		const pane = await paneWithOpenQuestion(t, {
			PI_SUBAGENT_IDLE_TIMEOUT: "45",
			PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()),
		});

		publishRunningSubagentCount(() => 1);
		t.after(() => publishRunningSubagentCount(() => 0));
		endTurn(t, pane);
		assert.ok(readAnswerWaitSidecar(pane.child.sessionFile), "the first end holds");

		pane.recorder.emit(agentStartEvent(), pane.ctx);
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		endTurn(t, pane);

		assert.equal(sidecar(pane.child.sessionFile)?.type, "ping");
		assert.equal(pane.shutdowns(), 1);
	});

	void it("a turn that ends by launching another child still declares the open question", async (t) => {
		const pane = await paneWithOpenQuestion(t, {
			PI_SUBAGENT_IDLE_TIMEOUT: "45",
			PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()),
		});

		publishRunningSubagentCount(() => 1);
		t.after(() => publishRunningSubagentCount(() => 0));
		endTurn(t, pane);
		pane.recorder.emit(agentStartEvent(), pane.ctx);
		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile), undefined, "the new run released the hold");

		pane.recorder.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() }, pane.ctx);
		pane.recorder.emit(
			{
				type: "tool_execution_end",
				toolCallId: "nested-launch",
				toolName: "subagent",
				result: { content: [{ type: "text", text: "started" }], terminate: true },
				isError: false,
			},
			pane.ctx,
		);
		pane.recorder.emit(agentEndEvent([assistantMessage("toolUse")]), pane.ctx);
		pane.recorder.emit({ type: "agent_settled", aborted: false }, pane.ctx);
		t.mock.timers.tick(1);

		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile)?.questionId, pane.id);
	});

	void it("a late drop while the last child's report starts a new run waits for that run to end", async (t) => {
		const pane = await paneWithQueuedQuestion(t);
		let runStarting = false;
		let runningChildren = 1;
		let shutdowns = 0;

		const ctx = extensionContext({ ui: pane.ctx.ui, isIdle: () => !runStarting, shutdown: () => (shutdowns += 1) });

		publishRunningSubagentCount(() => runningChildren);
		t.after(() => publishRunningSubagentCount(() => 0));
		pane.recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
		pane.recorder.emit({ type: "agent_settled", aborted: false }, ctx);
		assert.match(lastStatus(pane) ?? "", /^Waiting for your parent's answer/);

		runningChildren = 0;
		runStarting = true;
		answerLetters(pane.child.parentInbox, "dropped", "its reply_to is not a message id");
		await realWaitUntil(() => openQuestion() === undefined, 3000, "the late drop");
		t.mock.timers.tick(1);

		assert.equal(sidecar(pane.child.sessionFile), undefined, "the report's run decides the end");
		assert.equal(shutdowns, 0);
	});

	void it("a late drop after the deadline passed and before the run settled keeps the pane open while its own child runs", async (t) => {
		const pane = await paneWithQueuedQuestion(t);

		publishRunningSubagentCount(() => 1);
		t.after(() => publishRunningSubagentCount(() => 0));
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		pane.recorder.emit(agentEndEvent([assistantMessage("stop")]), pane.ctx);
		assert.ok(openQuestion(), "the expired question is still open at the end of the turn");

		answerLetters(pane.child.parentInbox, "dropped", "its reply_to is not a message id");
		await realWaitUntil(() => openQuestion() === undefined, 3000, "the late drop");
		pane.recorder.emit({ type: "agent_settled", aborted: false }, pane.ctx);
		t.mock.timers.tick(1);

		assert.equal(
			sidecar(pane.child.sessionFile),
			undefined,
			"a dropped question is no reason to end before its own child",
		);
		assert.equal(pane.shutdowns(), 0);
	});
});

const ATTENDED = { PI_SUBAGENT_AUTO_EXIT: "" };

void describe("an interactive child without auto-exit waits for its answer like an auto-exit one, and its pane stays open", () => {
	void it("holds at the end of its turn: the footer shows the wait, the wait is declared, and the answer wakes it", async (t) => {
		const pane = await receivingPaneWithOpenQuestion(t, {
			...ATTENDED,
			PI_SUBAGENT_IDLE_TIMEOUT: "180",
			PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()),
		});

		endTurn(t, pane);

		assert.match(lastStatus(pane) ?? "", new RegExp(`Waiting for your parent's answer to ${pane.id}`));
		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile)?.questionId, pane.id, "the hold is declared");
		assert.equal(awaitedQuestionId(), pane.id, "the hold waits for this answer");

		const answerId = publishLetterOf(pane, "note", pane.id);
		assert.deepEqual((await nthShown(pane, 1)).options, { deliverAs: "steer", triggerTurn: true });
		assert.equal(receiptOf(pane, answerId), `waiting for your answer to ${pane.id}; this reply ends its wait`);
		assert.equal(lastStatus(pane), undefined, "the answer ended the hold");
		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile), undefined);
		assert.equal(pane.shutdowns(), 0);
	});

	void it("at the reply deadline only the wait ends: no outcome, the pane stays open, and a later answer still wakes it", async (t) => {
		const pane = await receivingPaneWithOpenQuestion(t, {
			...ATTENDED,
			PI_SUBAGENT_IDLE_TIMEOUT: "180",
			PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()),
		});

		endTurn(t, pane);
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		t.mock.timers.tick(1);

		assert.equal(lastStatus(pane), undefined, "the footer is cleared");
		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile), undefined, "the declared wait ended");
		assert.equal(sidecar(pane.child.sessionFile), undefined, "no record: the parent's watcher would close the pane");
		assert.equal(pane.shutdowns(), 0);
		assert.equal(pane.child.exit.mock.callCount(), 0);
		assert.equal(openQuestion()?.id, pane.id, "the question stays open");
		const told = pane.recorder.sentMessages.at(-1);
		assert.deepEqual(told?.options, { triggerTurn: false });
		assert.match(JSON.stringify(told?.message.content), /No answer to your question came by the reply deadline/);

		endTurn(t, pane);
		assert.equal(pane.input(), undefined, "the next end does not hold again for the same question");

		const answerId = publishLetterOf(pane, "note", pane.id);
		assert.deepEqual((await nthShown(pane, 2)).options, { deliverAs: "steer", triggerTurn: true });
		assert.equal(receiptOf(pane, answerId), "idle; this note starts a turn");
		assert.equal(openQuestion(), undefined, "the late answer answers the question");
	});

	void it("when the parent's process is gone only the wait ends, and the question is the outcome when the pane closes", async (t) => {
		const parentProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => parentProcess.kill("SIGKILL"));

		const pane = await paneWithOpenQuestion(t, { ...ATTENDED, PI_SUBAGENT_PARENT_PID: String(parentProcess.pid) }, [
			"setTimeout",
			"setInterval",
			"Date",
		]);

		endTurn(t, pane);
		assert.match(lastStatus(pane) ?? "", /^Waiting for your parent's answer/);
		parentProcess.kill("SIGKILL");
		await once(parentProcess, "exit");
		t.mock.timers.tick(PRESENCE_POLL_MS);
		t.mock.timers.tick(PRESENCE_POLL_MS);

		assert.equal(lastStatus(pane), undefined, "the hold ended");
		assert.equal(sidecar(pane.child.sessionFile), undefined);
		assert.equal(pane.shutdowns(), 0);
		assert.match(
			JSON.stringify(pane.recorder.sentMessages.at(-1)?.message.content),
			/Your parent has no running process/,
		);
		assert.equal(openQuestion()?.id, pane.id);

		pane.recorder.emit(sessionShutdownEvent(), pane.ctx);
		const outcome = sidecar(pane.child.sessionFile);
		assert.equal(outcome?.type, "ping", "the pane closed with the question open");
		assert.equal(outcome?.message, `${QUESTION}\n\nLast report before the run ended:\n${REPORT}`);
	});

	void it("Escape stops waiting and stops mail until the operator types", async (t) => {
		const pane = await receivingPaneWithOpenQuestion(t, ATTENDED);
		endTurn(t, pane);
		pane.input()?.("\x1b");

		assert.equal(lastStatus(pane), undefined);
		const requestId = publishLetterOf(pane, "request", undefined);
		assert.deepEqual((await nthShown(pane, 1)).options, { triggerTurn: false });
		assert.equal(receiptOf(pane, requestId), "recorded without a turn because the session was stopped");
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		t.mock.timers.tick(1);
		assert.equal(pane.recorder.sentMessages.length, 1, "no deadline message after Escape");
	});

	void it("an answer that arrives during a reload waits for the restored hold and wakes the child", async (t) => {
		const pane = await paneWithOpenQuestion(t, ATTENDED);
		endTurn(t, pane);
		assert.equal(pane.shutdowns(), 0, "the pane stays open");
		assert.equal(awaitedQuestionId(), pane.id, "the child holds for the answer");

		let answerId = "";

		const next = reload(t, pane, () => {
			answerId = publishAnswer(pane, pane.id);
		});

		const shown = await firstShown(next);

		assert.equal(JSON.stringify(shown.message.details).includes(answerId), true);
		assert.deepEqual(shown.options, { deliverAs: "steer", triggerTurn: true }, "the answer wakes the child");
		assert.equal(
			takeReceipt(inboxPathForSession(pane.child.sessionFile), answerId)?.detail,
			`waiting for your answer to ${pane.id}; this reply ends its wait`,
		);
		assert.equal(openQuestion(), undefined, "it answers the question");
	});

	void it("after Escape and a /reload, the next end of a turn does not wait again for the escaped question (review F16)", async (t) => {
		const pane = await receivingPaneWithOpenQuestion(t, ATTENDED);
		endTurn(t, pane);
		pane.input()?.("\x1b");
		const next = reload(t, pane);
		assert.equal(openQuestion()?.id, pane.id, "the question survives the reload");

		next.recorder.emit(inputEvent(undefined), next.ctx);
		next.recorder.emit(agentStartEvent(), next.ctx);
		endTurn(t, next);

		assert.equal(lastStatus(next), undefined, "no footer for the escaped question");
		assert.equal(readAnswerWaitSidecar(pane.child.sessionFile), undefined, "no wait declared again");
		assert.equal(awaitedQuestionId(), undefined);
	});

	void it("after the parent is gone and a /reload, later ends of a turn neither hold nor repeat the notice (review F16)", async (t) => {
		const parentProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => parentProcess.kill("SIGKILL"));

		const pane = await paneWithOpenQuestion(t, { ...ATTENDED, PI_SUBAGENT_PARENT_PID: String(parentProcess.pid) }, [
			"setTimeout",
			"setInterval",
			"Date",
		]);

		endTurn(t, pane);
		parentProcess.kill("SIGKILL");
		await once(parentProcess, "exit");
		t.mock.timers.tick(PRESENCE_POLL_MS);
		t.mock.timers.tick(PRESENCE_POLL_MS);
		assert.match(
			JSON.stringify(pane.recorder.sentMessages.at(-1)?.message.content),
			/Your parent has no running process/,
		);

		const next = reload(t, pane);

		for (let turn = 0; turn < 2; turn += 1) {
			next.recorder.emit(agentStartEvent(), next.ctx);
			endTurn(t, next);
			t.mock.timers.tick(PRESENCE_POLL_MS);
			t.mock.timers.tick(PRESENCE_POLL_MS);
		}

		assert.equal(lastStatus(next), undefined, "no hold for a question whose wait ended");
		assert.equal(next.recorder.sentMessages.length, 0, "no second parent-gone notice");
		assert.equal(openQuestion()?.id, pane.id, "the question stays open");
	});

	void it("a question its parent declined (ask-and-end) is not held for, and is the outcome as asked when the pane closes (review F16)", async (t) => {
		const child = loadChild(t, {
			env: {
				...INTERACTIVE_AUTO_EXIT,
				...ATTENDED,
				PI_SUBAGENT_IDLE_TIMEOUT: "180",
				PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()),
			},
		});

		const pane = paneRuntime(child.recorder);
		child.recorder.emit({ type: "session_start", reason: "startup" }, pane.ctx);
		child.recorder.emit(agentStartEvent(), pane.ctx);
		const decline = "your parent waits for your result and reads nothing until you finish";
		const parent = setInterval(() => answerLetters(child.parentInbox, "declined", decline), 5);
		let asked;

		try {
			asked = await child.ask({});
		} finally {
			clearInterval(parent);
		}

		assert.match(JSON.stringify(asked), /Your parent cannot answer while you run/);
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		endTurn(t, pane);

		assert.equal(lastStatus(pane), undefined, "no footer: no answer can come");
		assert.equal(readAnswerWaitSidecar(child.sessionFile), undefined, "no wait declared to the parent's idle clock");
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);
		t.mock.timers.tick(1);
		assert.equal(pane.recorder.sentMessages.length, 0, "no deadline notice that promises a late answer");

		child.recorder.emit(sessionShutdownEvent(), pane.ctx);
		const outcome = sidecar(child.sessionFile);
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, QUESTION, "the declined question is the outcome as asked");
	});
});
