import { spawn } from "node:child_process";
import { once } from "node:events";
import type { TestContext } from "node:test";
import type { TerminalInputHandler } from "@earendil-works/pi-coding-agent";
import { publishLetter } from "../../src/runtime/message-sender.ts";
import { answersAwaitedQuestion, noteShownLetter, openQuestion } from "../../src/runtime/open-question.ts";
import { createLetterId, inboxPathForSession, takeReceipt } from "../../src/session/inbox.ts";
import { isEscapeKey } from "../../src/tools/answer-hold.ts";
import { readAnswerWaitSidecar } from "../../src/session/answer-wait-sidecar.ts";
import { answerLetters, type Child, type ChildEnv, loadChild, QUESTION, sidecar } from "../support/child-question.ts";
import { assert, describe, it } from "../support/index.ts";
import { commandContext, extensionContext, recordingUi } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { subagentDoneExtension } from "../support/project.ts";
import { assistantMessage } from "./agent-loop-messages.ts";
import { agentEndEvent, agentStartEvent, inputEvent, messageEndEvent } from "./extension-events.ts";

/**
 * An interactive auto-exit child whose question is open stays open at the end
 * of its run (ADR 0006, "Questions"; ticket 14; `src/tools/answer-hold.ts`),
 * through the real child extension: the answer is a wake, the reply deadline
 * and a parent whose process exits end the run as "needs input", and Escape
 * or operator input during the hold is a takeover with no automatic outcome
 * until `/auto-exit`.
 */

const DEADLINE_SECONDS = 60;

/** The poll interval of `src/runtime/parent-presence-watch.ts`. */
const PRESENCE_POLL_MS = 2000;

/** Real time the receiver's live drain gets to show a letter after a reload. */
const ANSWER_WAIT_LIMIT_MS = 5000;

const INTERACTIVE_AUTO_EXIT = {
	PI_SUBAGENT_SURFACE: "pane-1",
	PI_SUBAGENT_AUTO_EXIT: "1",
	PI_SUBAGENT_REPLY_DEADLINE: String(DEADLINE_SECONDS),
};

const REPORT = "The tables are imported; the schema table waits for the answer.";

/** The parent's reply to question `id`, as the receiver shows it. */
function answerLetter(id: string) {
	return { id: "m-1a2b3c4d", kind: "note", replyTo: id, from: { name: "root", agent: "" } };
}

/** One runtime of the child extension in a TUI pane. */
interface Runtime {
	recorder: ExtensionRecorder;
	ctx: ReturnType<typeof extensionContext>;
	shutdowns(): number;
	/** The raw terminal input listener the hold registered, if any. */
	input(): TerminalInputHandler | undefined;
}

interface Pane extends Runtime {
	child: Child;
	id: string;
}

/** A TUI context for `recorder` that counts shutdown requests and keeps the raw input listener. */
function paneRuntime(recorder: ExtensionRecorder): Runtime {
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

/**
 * `/reload` of the idle child: the runtime shuts down for a reload, and a new
 * runtime of the extension starts; `between` runs in the gap, when no receiver reads the inbox.
 */
function reload(t: TestContext, pane: Pane, between: () => void = () => undefined): Runtime {
	pane.recorder.emit({ type: "session_shutdown", reason: "reload" }, pane.ctx);
	between();
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);
	const next = paneRuntime(recorder);
	recorder.emit({ type: "session_start", reason: "reload" }, next.ctx);
	t.after(() => recorder.emit({ type: "session_shutdown", reason: "quit" }, next.ctx));

	return next;
}

/** Load the child with `env` over the interactive auto-exit launch, ask a live question on real timers, then mock the clock (and `apis`) from now. */
async function paneWithOpenQuestion(
	t: TestContext,
	env: ChildEnv = {},
	apis: Array<"setTimeout" | "setInterval" | "Date"> = ["setTimeout", "Date"],
): Promise<Pane> {
	const child = loadChild(t, { env: { ...INTERACTIVE_AUTO_EXIT, ...env } });
	const ids: string[] = [];
	const parent = setInterval(() => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")), 5);

	try {
		await child.ask({});
	} finally {
		clearInterval(parent);
	}

	const runtime = paneRuntime(child.recorder);
	// The run that asked has started; operator input after this is a takeover.
	child.recorder.emit(agentStartEvent(), runtime.ctx);
	t.mock.timers.enable({ apis, now: Date.now() });

	return { ...runtime, child, id: ids[0] };
}

/** The model ends its turn with `text`; the shutdown request fires on the next tick. */
function endTurn(t: TestContext, pane: Runtime, text = REPORT) {
	const message = { ...assistantMessage("stop"), content: [{ type: "text" as const, text }] };
	pane.recorder.emit(messageEndEvent(message), pane.ctx);
	pane.recorder.emit(agentEndEvent([message]), pane.ctx);
	pane.recorder.emit({ type: "agent_settled", aborted: false }, pane.ctx);
	t.mock.timers.tick(1);
}

function lastStatus(pane: Runtime): string | undefined {
	return pane.ctx.ui.statuses.at(-1)?.text;
}

void describe("an interactive auto-exit child waits for its answer (ticket 14)", () => {
	void it("stays open while its question is open; the answer wakes it, and its next end closes it", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);

		assert.equal(pane.shutdowns(), 0, "the pane stays open");
		assert.equal(sidecar(pane.child.sessionFile), undefined, "no outcome while it waits");
		assert.match(lastStatus(pane) ?? "", new RegExp(`Waiting for your parent's answer to ${pane.id}`));
		assert.ok(answersAwaitedQuestion({ replyTo: pane.id }, "parent"), "the answer is a wake");
		assert.equal(answersAwaitedQuestion({ replyTo: pane.id }, "child"), false);
		assert.equal(answersAwaitedQuestion({ replyTo: "m-00000000" }, "parent"), false);

		// The receiver shows the answer; it starts a turn, and the run that follows ends normally.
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

	// Review round 1, P1: Pi prepares the woken run (compaction, before_agent_start) before agent_start.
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

	// Review round 1, P2: Pi allows /reload while the session is idle.
	void it("a reload keeps the hold: the answer still wakes the child, and its next end closes it", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		const next = reload(t, pane);

		assert.ok(answersAwaitedQuestion({ replyTo: pane.id }, "parent"), "the answer is still a wake");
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

	// Review round 2, P2: the new receiver's start drain records letters without a turn.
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

		// The live drain (inbox watcher or poll, on real timers) shows it after the restored hold.
		const limit = performance.now() + ANSWER_WAIT_LIMIT_MS;

		while (next.recorder.sentMessages.length < 2 && performance.now() < limit) {
			// Polling is sequential by nature; setTimeout is mocked here.
			// oxlint-disable-next-line no-await-in-loop
			await new Promise((done) => setImmediate(done));
		}

		const [answer, later] = next.recorder.sentMessages;
		assert.deepEqual(answer.message.details, {
			letterId: answerId,
			kind: "note",
			relation: "parent",
			from: { name: "root", agent: "" },
			replyTo: pane.id,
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

		assert.equal(answersAwaitedQuestion({ replyTo: pane.id }, "parent"), false);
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
		assert.equal(answersAwaitedQuestion({ replyTo: pane.id }, "parent"), false, "the answer no longer wakes it");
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

	void it("operator input during the hold is a takeover too", async (t) => {
		const pane = await paneWithOpenQuestion(t);
		endTurn(t, pane);
		pane.recorder.emit(inputEvent(undefined), pane.ctx);
		t.mock.timers.tick(DEADLINE_SECONDS * 1000);

		assert.equal(pane.shutdowns(), 0);
		assert.equal(sidecar(pane.child.sessionFile), undefined);
	});

	void it("declares the hold to the parent's idle clock, keeps it across a reload, and withdraws it with the hold", async (t) => {
		// Only a child with an idle budget declares; the parent gave it the run's start instant with the budget.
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

/** Wait on real time, with the clock mocked: setImmediate is not mocked, and the late-receipt watch polls on a real interval. */
async function realWaitUntil(done: () => boolean, ms: number, what: string): Promise<void> {
	const until = performance.now() + ms;

	while (!done()) {
		if (performance.now() > until) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setImmediate(resolve));
	}
}

/** Load the child and ask with no receipt within the send's 2 s wait (the parent is busy), then mock the clock. */
async function paneWithQueuedQuestion(t: TestContext): Promise<Pane> {
	const child = loadChild(t, { env: INTERACTIVE_AUTO_EXIT });
	const result = await child.ask({});
	const id = /Message id: (m-[0-9a-f]{8})\./.exec(result.content.map((block) => block.text ?? "").join(""))?.[1];
	assert.ok(id, "the question went out queued");
	const runtime = paneRuntime(child.recorder);
	child.recorder.emit(agentStartEvent(), runtime.ctx);
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

	return { ...runtime, child, id };
}

// Found in review: only subagent_wait_answer read a late receipt, and an interactive child never gets that tool.
void describe("an interactive auto-exit child holding for a queued question reads its late receipt", () => {
	void it("a late decline ends the held pane as needs input", async (t) => {
		t.mock.method(process, "exit", () => {});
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
