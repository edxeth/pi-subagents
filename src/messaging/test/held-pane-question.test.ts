import type { TestContext } from "node:test";
import type { TerminalInputHandler } from "@earendil-works/pi-coding-agent";
import { publishLetter } from "../message-sender.ts";
import { openQuestion } from "../questions/open-question.ts";
import { createLetterId, inboxPathForSession, type MessageKind, takeReceipt } from "../inbox.ts";
import {
	answerLetters,
	type Child,
	type ChildEnv,
	loadChild,
	QUESTION,
	sidecar,
} from "../../../test/support/child-question.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { commandContext, extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { subagentDoneExtension } from "../../../test/support/project.ts";
import { assistantMessage } from "../../../test/support/agent-loop-messages.ts";
import {
	agentEndEvent,
	agentStartEvent,
	inputEvent,
	messageEndEvent,
	sessionShutdownEvent,
} from "../../../test/support/extension-events.ts";

const AUTO_EXIT: ChildEnv = {
	PI_SUBAGENT_SURFACE: "pane-1",
	PI_SUBAGENT_AUTO_EXIT: "1",
	PI_SUBAGENT_REPLY_DEADLINE: "60",
};

const NO_AUTO_EXIT: ChildEnv = { ...AUTO_EXIT, PI_SUBAGENT_AUTO_EXIT: "" };

const DECLINE = "your parent waits for your result and reads nothing until you finish";

const SHOWN_LIMIT_MS = 5000;

interface PaneRuntime {
	recorder: ExtensionRecorder;
	ctx: ReturnType<typeof extensionContext>;
	input(): TerminalInputHandler | undefined;
}

interface HeldPane extends PaneRuntime {
	child: Child;
}

function paneRuntime(recorder: ExtensionRecorder) {
	let listener: TerminalInputHandler | undefined;

	const ui = recordingUi({
		onTerminalInput: (handler) => {
			listener = handler;

			return () => {
				listener = undefined;
			};
		},
	});

	return { recorder, ctx: extensionContext({ ui }), input: () => listener } satisfies PaneRuntime;
}

async function askedPane(t: TestContext, env: ChildEnv, parent: (inbox: string) => void, typedFirst = false) {
	const child = loadChild(t, { env });
	const runtime = paneRuntime(child.recorder);
	child.recorder.emit({ type: "session_start", reason: "startup" }, runtime.ctx);
	child.recorder.emit(agentStartEvent(), runtime.ctx);

	if (typedFirst) child.recorder.emit(inputEvent("steer"), runtime.ctx);
	const answering = setInterval(() => parent(child.parentInbox), 5);

	try {
		await child.ask({});
	} finally {
		clearInterval(answering);
	}

	return { ...runtime, child } satisfies HeldPane;
}

function endTurn(pane: PaneRuntime) {
	const message = { ...assistantMessage("stop"), content: [{ type: "text" as const, text: "Imported the tables." }] };
	pane.recorder.emit(messageEndEvent(message), pane.ctx);
	pane.recorder.emit(agentEndEvent([message]), pane.ctx);
	pane.recorder.emit({ type: "agent_settled", aborted: false }, pane.ctx);
}

function reload(t: TestContext, pane: HeldPane) {
	pane.recorder.emit({ type: "session_shutdown", reason: "reload" }, pane.ctx);
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);
	const next = paneRuntime(recorder);
	recorder.emit({ type: "session_start", reason: "reload" }, next.ctx);
	t.after(() => recorder.emit(sessionShutdownEvent(), next.ctx));

	return { ...next, child: pane.child } satisfies HeldPane;
}

function send(pane: HeldPane, kind: MessageKind, replyTo: string | undefined) {
	const id = createLetterId();

	publishLetter(
		{ label: "scout", inbox: inboxPathForSession(pane.child.sessionFile) },
		{ inbox: pane.child.parentInbox, name: "root", agent: "", cwd: "/repo" },
		{ kind, body: "Use schema v2.", replyTo },
		id,
	);

	return id;
}

async function shownWhere(pane: PaneRuntime, customType: string) {
	const limit = performance.now() + SHOWN_LIMIT_MS;
	const found = () => pane.recorder.sentMessages.find((sent) => sent.message.customType === customType);

	while (!found() && performance.now() < limit) {
		// oxlint-disable-next-line no-await-in-loop -- polling the receiver's next pass
		await new Promise((done) => setImmediate(done));
	}

	const shown = found();
	assert.ok(shown, "the message was shown");

	return shown;
}

async function escapedThenReloaded(t: TestContext) {
	const pane = await askedPane(t, AUTO_EXIT, (inbox) => answerLetters(inbox, "accepted", "idle"));
	endTurn(pane);
	pane.input()?.("\x1b");
	const next = reload(t, pane);
	const command = next.recorder.commands.get("auto-exit");
	assert.ok(command);
	await command.handler("", commandContext());

	return next;
}

void describe("an operator-held pane and its open question", () => {
	void it("Escape in the hold, /reload, then /auto-exit: the parent's note answer wakes the child again (review F20)", async (t) => {
		const pane = await escapedThenReloaded(t);
		const question = openQuestion()?.id;
		assert.ok(question, "the question survives the reload");
		const answer = send(pane, "note", question);
		const shown = await shownWhere(pane, "subagent_message");

		assert.deepEqual(shown.options, { deliverAs: "steer", triggerTurn: true });
		assert.equal(
			takeReceipt(inboxPathForSession(pane.child.sessionFile), answer)?.detail,
			"idle; this note starts a turn",
		);
	});

	void it("Escape in the hold, /reload, then /auto-exit: a request wakes the child again (review F20)", async (t) => {
		const pane = await escapedThenReloaded(t);
		send(pane, "request", undefined);
		const shown = await shownWhere(pane, "subagent_message");

		assert.deepEqual(shown.options, { deliverAs: "steer", triggerTurn: true });
	});

	void it("a taken-over auto-exit pane whose question was declined writes it at the close, also after a /reload (review F22)", async (t) => {
		const pane = await askedPane(t, AUTO_EXIT, (inbox) => answerLetters(inbox, "declined", DECLINE), true);
		assert.equal(openQuestion()?.waitEnded, "declined");
		const next = reload(t, pane);
		next.recorder.emit(sessionShutdownEvent(), next.ctx);

		const outcome = sidecar(pane.child.sessionFile);
		assert.equal(outcome?.type, "ping", "the question is the outcome, not done");
		assert.equal(outcome?.message, QUESTION);
	});

	void it("a late decline of a held pane's queued question is shown to the model without a turn (review F23)", async (t) => {
		const pane = await askedPane(t, NO_AUTO_EXIT, () => {});
		endTurn(pane);
		answerLetters(pane.child.parentInbox, "declined", DECLINE);
		const shown = await shownWhere(pane, "pi-subagent-question-declined");

		assert.deepEqual(shown.options, { triggerTurn: false });
		assert.match(JSON.stringify(shown.message.content), /Your parent cannot answer while you run/);
		assert.equal(openQuestion()?.waitEnded, "declined");
	});
});
