import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { admitLetterToTask } from "../../src/runtime/message-budgets.ts";
import { renderMessageEnvelope } from "../../src/runtime/message-envelope.ts";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { startObservationTask } from "../../src/runtime/observation-ledger.ts";
import {
	answeredBy,
	forgetOpenQuestion,
	recordOpenQuestion,
	setWaitingForAnswer,
} from "../../src/runtime/open-question.ts";
import { sendLetter } from "../../src/runtime/message-sender.ts";
import { installTaskScope } from "../../src/runtime/task-scope.ts";
import {
	createLetterId,
	inboxPathForSession,
	type Letter,
	type LetterSender,
	type Receipt,
	takeReceipt,
	writeLetter,
} from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, extensionContext, ExtensionRecorder, it, sleep } from "../support/index.ts";
import { inputEvent, sessionShutdownEvent, sessionStartEvent } from "../tools/extension-events.ts";

const execFileAsync = promisify(execFile);

const REPO_ROOT = new URL("../..", import.meta.url);

const PARENT: LetterSender = { inbox: "/sessions/parent.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

/** The envelope a child renders for its parent's letters; ticket 04 made the sender relation an argument. */
const AS_PARENT = { relation: "parent" } as const;

const FAST_POLL_MS = 20;

const WAIT_LIMIT_MS = 3000;

const MINUTE_MS = 60_000;

/** The pair budget of ADR 0006, "Budgets": 8 messages from one sender to one receiver per task. */
const PAIR_BUDGET_DROP =
	"the pair budget (8 messages from one sender to one receiver per task) is spent; it resets when the receiver gets a new task";

const RESETS = "it resets when the receiver gets a new task";

const RECEIVER_LETTERS_DROP = `the receiver's message budget (24 messages per task from all senders) is spent; ${RESETS}`;

const WAKE_DROP = `the wake budget (4 wakes per task) is spent, and this request would wake the idle receiver; a note does not wake it and still passes; ${RESETS}`;

const DUPLICATE_DROP =
	"the duplicate budget dropped it: the same text with the same reply_to from this sender within 10 s";

/** 24 KiB, the receiver's byte budget per task. */
const RECEIVER_BYTES = 24 * 1024;

function receiverBytesDrop(left: number, bytes: number): string {
	return `the receiver's byte budget (24 KiB of rendered messages per task, header included) has ${left} bytes left and this message is ${bytes} bytes; ${RESETS}`;
}

async function waitForReceipt(inbox: string, id: string): Promise<Receipt> {
	const deadline = Date.now() + WAIT_LIMIT_MS;

	for (;;) {
		const receipt = takeReceipt(inbox, id);

		if (receipt) return receipt;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the receipt of ${id}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(5);
	}
}

/** A sender other than the parent, for the budget module alone: the receiver's default rule admits only the parent. */
function otherSender(name: string): LetterSender {
	return { inbox: `/sessions/${name}.jsonl.inbox`, name, agent: "worker", cwd: "/repo" };
}

function letter(overrides: Partial<Letter> = {}): Letter {
	return {
		id: createLetterId(),
		kind: "note",
		body: "Switch to the v2 schema.",
		replyTo: undefined,
		sentAt: Date.now(),
		from: PARENT,
		...overrides,
	};
}

interface ReceiverHarness {
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	sessionFile: string;
	inbox: string;
	setIdle(idle: boolean): void;
	/** Deliver one letter and return the receiver's receipt. */
	deliver(sent: Letter): Promise<Receipt>;
	stop(): void;
}

/** A started child receiver that got its launch task, as `pi` does for a launch: session start, then the task prompt. */
function startedReceiver(options: { mode?: ExtensionContext["mode"]; sessionFile?: string } = {}): ReceiverHarness {
	const sessionFile = options.sessionFile ?? join(createTestDir(), "child.jsonl");
	const recorder = new ExtensionRecorder();
	let idle = true;
	const mode = options.mode ?? "tui";

	installMessageReceiver(
		recorder.api,
		{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT.inbox },
		{ pollIntervalMs: FAST_POLL_MS },
	);
	const ctx = extensionContext({ mode, hasUI: mode === "tui", cwd: "/repo", isIdle: () => idle });
	// Pi's agent loop has a live abort signal while the session is busy with a run (`ctx.signal` is a getter in Pi).
	const loop = new AbortController();
	Object.defineProperty(ctx, "signal", { get: () => (idle ? undefined : loop.signal) });
	recorder.emit(sessionStartEvent(), ctx);
	recorder.emit(inputEvent(undefined, "interactive"), ctx);
	const inbox = inboxPathForSession(sessionFile);

	return {
		recorder,
		ctx,
		sessionFile,
		inbox,
		setIdle: (value) => {
			idle = value;
		},
		deliver: (sent) => {
			writeLetter(inbox, sent);

			return waitForReceipt(inbox, sent.id);
		},
		stop: () => recorder.emit(sessionShutdownEvent(), ctx),
	};
}

void describe("message budgets per task (ADR 0006, Budgets)", () => {
	void it("drops the ninth different message from one sender, sent slowly, and the sender's receipt names the pair budget", async () => {
		const h = startedReceiver();

		try {
			// A slow exchange: one message a minute, each one different, so no rate window or duplicate check applies.
			const start = Date.now() - 10 * MINUTE_MS;

			for (let index = 0; index < 8; index += 1) {
				const sent = letter({ body: `Step ${index}: use schema v${index}.`, sentAt: start + index * MINUTE_MS });
				// Each message waits for the previous receipt, as a model does.
				// oxlint-disable-next-line no-await-in-loop
				assert.equal((await h.deliver(sent)).verdict, "accepted", `message ${index + 1}`);
			}

			const receipt = await sendLetter(
				{ label: "worker", inbox: inboxPathForSession(h.sessionFile) },
				PARENT,
				{ kind: "note", body: "Step 8: use schema v8.", replyTo: undefined },
				{ timeoutMs: WAIT_LIMIT_MS, pollMs: 5 },
			);

			assert.equal(receipt.verdict, "dropped");
			assert.equal(receipt.text, `Dropped by worker: ${PAIR_BUDGET_DROP}.`);
			assert.equal(h.recorder.sentMessages.length, 8, "a dropped message never reaches the model");
		} finally {
			h.stop();
		}
	});

	void it("drops a request that would wake the idle receiver a fifth time, naming the wake budget; notes and steers still pass", async () => {
		const h = startedReceiver();

		try {
			for (let index = 0; index < 4; index += 1) {
				const request = letter({ kind: "request", body: `Request ${index}` });
				// oxlint-disable-next-line no-await-in-loop
				assert.deepEqual(await h.deliver(request), {
					id: request.id,
					verdict: "accepted",
					detail: "idle; this request starts a turn",
				});
			}

			const fifth = letter({ kind: "request", body: "Request 4" });
			assert.deepEqual(await h.deliver(fifth), { id: fifth.id, verdict: "dropped", detail: WAKE_DROP });

			const note = letter({ body: "A note needs no wake." });
			assert.deepEqual(await h.deliver(note), {
				id: note.id,
				verdict: "accepted",
				detail: "idle; it reads this at its next turn",
			});

			// Pi starts a run: busy, and positively running.
			h.setIdle(false);
			h.recorder.emit({ type: "agent_start" }, h.ctx);
			const steer = letter({ kind: "request", body: "A request to a working receiver steers it." });
			assert.deepEqual(await h.deliver(steer), { id: steer.id, verdict: "accepted", detail: "working" });
			assert.deepEqual(
				h.recorder.sentMessages.map((sent) => sent.options),
				[
					...Array.from({ length: 4 }, () => ({ deliverAs: "steer", triggerTurn: true })),
					{ triggerTurn: false },
					{ deliverAs: "steer", triggerTurn: true },
				],
			);
		} finally {
			h.stop();
		}
	});

	// Orchestrator decision for ticket 14: the reply to the member's own open question is exempt from the wake budget (it asked for that wake).
	void it("wakes a child that spent its wake budget with the answer to its open question, once; a plain request is still dropped", async () => {
		const h = startedReceiver();

		try {
			for (let index = 0; index < 4; index += 1) {
				// oxlint-disable-next-line no-await-in-loop
				assert.equal((await h.deliver(letter({ kind: "request", body: `Request ${index}` }))).verdict, "accepted");
			}

			// The child asked its parent, ended its turn, and its interactive auto-exit pane stays open for the answer.
			const question = createLetterId();
			recordOpenQuestion({ id: question, body: "Which schema?", askedAt: Date.now() });
			setWaitingForAnswer(true);

			const plain = letter({ kind: "request", body: "Also rename the table." });
			assert.deepEqual(await h.deliver(plain), { id: plain.id, verdict: "dropped", detail: WAKE_DROP });

			const answer = letter({ body: "Use schema v2.", replyTo: question });
			assert.deepEqual(await h.deliver(answer), {
				id: answer.id,
				verdict: "accepted",
				detail: "idle; this request starts a turn",
			});
			// The four requests, then the answer once; the dropped request is not shown.
			assert.equal(h.recorder.sentMessages.length, 5);
			const shown = h.recorder.sentMessages[4];
			assert.deepEqual(shown.message.details, {
				letterId: answer.id,
				kind: "note",
				relation: "parent",
				from: { name: "root", agent: "" },
				replyTo: question,
			});
			assert.deepEqual(shown.options, { deliverAs: "steer", triggerTurn: true }, "it wakes the child");
			assert.equal(answeredBy(question), answer.id, "it answers the question");
		} finally {
			h.stop();
			forgetOpenQuestion();
		}
	});

	// ADR 0006: the receiver's message-from rule drops a letter at intake, before any budget admits it, so a refused letter spends nothing.
	void it("spends no budget on letters the receiver's message-from rule drops", async () => {
		const h = startedReceiver();
		const stranger = otherSender("w1");

		const ruleDrop =
			"the sender is neither this agent's parent nor one of its children, and its message-from rule (parent, children) does not allow it";

		try {
			// 24 wake requests: enough to spend the receiver's letter budget, the wake budget and the pair budget if they counted.
			for (let index = 0; index < 24; index += 1) {
				const refused = letter({ from: stranger, kind: "request", body: `Refused ${index}` });
				// oxlint-disable-next-line no-await-in-loop
				assert.deepEqual(await h.deliver(refused), { id: refused.id, verdict: "dropped", detail: ruleDrop });
			}

			for (let index = 0; index < 8; index += 1) {
				const allowed = letter({ kind: index < 4 ? "request" : "note", body: `Allowed ${index}` });
				// oxlint-disable-next-line no-await-in-loop
				assert.equal((await h.deliver(allowed)).verdict, "accepted", `parent message ${index + 1}`);
			}

			assert.equal(h.recorder.sentMessages.length, 8, "only the parent's messages reach the model");
		} finally {
			h.stop();
		}
	});

	void it("keeps the same short answer to two different questions, and drops it repeated for one question within 10 s", async () => {
		const h = startedReceiver();
		const firstQuestion = createLetterId();
		const secondQuestion = createLetterId();
		const at = Date.now();

		try {
			const verdicts = [];

			for (const sent of [
				letter({ body: "Yes.", replyTo: firstQuestion, sentAt: at }),
				letter({ body: "Yes.", replyTo: secondQuestion, sentAt: at + 1000 }),
				letter({ body: "Yes.", replyTo: firstQuestion, sentAt: at + 2000 }),
				letter({ body: "Yes.", replyTo: firstQuestion, sentAt: at + 11_000 }),
				letter({ body: "Done.", sentAt: at }),
				letter({ body: "Done.", sentAt: at + 10_000 }),
				letter({ body: "Done.", sentAt: at + 20_001 }),
			]) {
				// oxlint-disable-next-line no-await-in-loop
				const receipt = await h.deliver(sent);
				verdicts.push(receipt.verdict === "dropped" ? receipt.detail : receipt.verdict);
			}

			assert.deepEqual(verdicts, [
				"accepted",
				"accepted",
				DUPLICATE_DROP,
				"accepted",
				"accepted",
				DUPLICATE_DROP,
				"accepted",
			]);
		} finally {
			h.stop();
		}
	});

	void it("stops four senders into one receiver at the receiver's 24 messages per task", () => {
		startObservationTask(undefined);

		const senders = ["w1", "w2", "w3", "w4"].map((name) => otherSender(name));
		let accepted = 0;

		for (let round = 0; round < 6; round += 1) {
			for (const from of senders) {
				if (admitLetterToTask(letter({ from, body: `round ${round}` }), `round ${round}`, false) === undefined) {
					accepted += 1;
				}
			}
		}

		assert.equal(accepted, 24);
		const fifthSender = otherSender("w5");
		assert.equal(admitLetterToTask(letter({ from: fifthSender, body: "new" }), "new", false), RECEIVER_LETTERS_DROP);
		assert.equal(
			admitLetterToTask(letter({ from: senders[0], body: "seventh" }), "seventh", false),
			RECEIVER_LETTERS_DROP,
			"the first sender has spent 6 of its 8, so the receiver's budget refuses it",
		);
	});

	void it("counts the rendered UTF-8 bytes of multibyte text from a long path, header included, against the receiver's 24 KiB", () => {
		startObservationTask(undefined);

		const longFolder = `/work/${"très-long-dossier/".repeat(9)}é`;

		const senders = ["é1", "é2", "é3", "é4"].map((name) => ({
			inbox: `/sessions/${name}.inbox`,
			name,
			agent: "worker",
			cwd: longFolder,
		}));

		const body = "€".repeat(600);
		const accepted: string[] = [];
		let drop: { rendered: string; refusal: string } | undefined;

		for (let index = 0; !drop; index += 1) {
			const sent = letter({ from: senders[index % senders.length], body: `${body} ${index}` });
			const rendered = renderMessageEnvelope(sent, "/repo", AS_PARENT);
			const refusal = admitLetterToTask(sent, rendered, false);

			if (refusal === undefined) accepted.push(rendered);
			else drop = { rendered, refusal };
		}

		const spent = accepted.reduce((sum, rendered) => sum + Buffer.byteLength(rendered), 0);
		const nextBytes = Buffer.byteLength(drop.rendered);
		assert.ok(
			drop.rendered.includes(`Paths in it refer to ${longFolder}.`),
			"the long path is part of what is counted",
		);
		assert.ok(spent <= RECEIVER_BYTES && spent + nextBytes > RECEIVER_BYTES, `${spent} + ${nextBytes}`);
		assert.equal(drop.refusal, receiverBytesDrop(RECEIVER_BYTES - spent, nextBytes));
		assert.ok(
			accepted.length < 24 && accepted.length <= 4 * 8,
			"neither the letter count nor a pair budget refused it",
		);
		assert.ok(
			[...accepted, drop.rendered].reduce((sum, rendered) => sum + rendered.length, 0) <= RECEIVER_BYTES,
			"counting characters instead of bytes would have accepted it",
		);
	});

	void it("counts the header: a body that fits the bytes left is dropped when its rendered message does not", () => {
		startObservationTask(undefined);

		const senders = ["a", "b", "c", "d"].map((name) => otherSender(name));

		for (let index = 0; index < 11; index += 1) {
			const sent = letter({ from: senders[index % 4], body: `filler ${index}` });
			assert.equal(admitLetterToTask(sent, "x".repeat(2048), false), undefined);
		}

		const multibyte = letter({ from: senders[3], body: "€".repeat(680) });
		const rendered = renderMessageEnvelope(multibyte, "/repo", AS_PARENT);
		assert.ok(Buffer.byteLength(multibyte.body) <= 2048 && Buffer.byteLength(rendered) > 2048);
		assert.equal(admitLetterToTask(multibyte, rendered, false), receiverBytesDrop(2048, Buffer.byteLength(rendered)));
		assert.equal(admitLetterToTask(letter({ from: senders[3], body: "fits" }), "y".repeat(2048), false), undefined);
		assert.equal(admitLetterToTask(letter({ from: senders[0], body: "one" }), "z", false), receiverBytesDrop(0, 1));
	});

	void it("keeps a spent budget across a reload and through runtime prompts, and resets it on the human's prompt", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const first = startedReceiver({ sessionFile });

		for (let index = 0; index < 8; index += 1) {
			// oxlint-disable-next-line no-await-in-loop
			await first.deliver(letter({ body: `Step ${index}` }));
		}

		first.recorder.emit({ type: "session_shutdown", reason: "reload" }, first.ctx);
		const reloaded = new ExtensionRecorder();
		installMessageReceiver(
			reloaded.api,
			{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT.inbox },
			{ pollIntervalMs: FAST_POLL_MS },
		);
		const ctx = extensionContext({ mode: "tui", cwd: "/repo", isIdle: () => true });
		reloaded.emit({ type: "session_start", reason: "reload" }, ctx);
		const inbox = inboxPathForSession(sessionFile);

		async function verdictOf(body: string): Promise<string> {
			const sent = letter({ body });
			writeLetter(inbox, sent);
			const receipt = await waitForReceipt(inbox, sent.id);

			return receipt.verdict === "dropped" ? receipt.detail : receipt.verdict;
		}

		try {
			assert.equal(await verdictOf("after the reload"), PAIR_BUDGET_DROP);
			reloaded.emit(inputEvent(undefined, "extension"), ctx);
			assert.equal(
				await verdictOf("after a runtime prompt"),
				PAIR_BUDGET_DROP,
				"a prompt the runtime sends starts no task",
			);
			reloaded.emit(inputEvent(undefined, "interactive"), ctx);
			assert.equal(await verdictOf("after the human's prompt"), "accepted");
		} finally {
			reloaded.emit(sessionShutdownEvent(), ctx);
		}
	});

	void it("continues a spent budget in a new process for a wrap-up or a resume without a task, and resets it on a resume with a new task", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");

		assert.deepEqual(await receiverProcess(sessionFile, ["new task", ...Array.from({ length: 9 }, () => "send")]), [
			...Array.from({ length: 8 }, () => "accepted"),
			PAIR_BUDGET_DROP,
		]);
		assert.deepEqual(
			await receiverProcess(sessionFile, ["new task", "send"], { wrapUp: true }),
			[PAIR_BUDGET_DROP],
			"the timeout wrap-up run gets a prompt, and it is not a new task",
		);
		assert.deepEqual(await receiverProcess(sessionFile, ["send"]), [PAIR_BUDGET_DROP], "a resume without a task");
		assert.deepEqual(
			await receiverProcess(sessionFile, ["new task", "send"]),
			["accepted"],
			"a resume with a new task",
		);
		assert.deepEqual(await receiverProcess(sessionFile, ["send"]), ["accepted"], "the reset outlives the process");
	});

	void it("drops every letter until the next task when the task budget file cannot be read, and says why", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		writeFileSync(`${sessionFile}.task-budget`, "{");
		const recorder = new ExtensionRecorder();
		installTaskScope(recorder.api, { PI_SUBAGENT_SESSION: sessionFile });
		const ctx = extensionContext();

		assert.throws(
			() => recorder.emit(sessionStartEvent(), ctx),
			/Cannot restore the observation budget from .*child\.jsonl\.task-budget: not JSON.*messages to this session are dropped, and no needs-attention alert is sent, until the next task/,
		);
		assert.equal(admitLetterToTask(letter(), "short", false), receiverBytesDrop(0, 5));
		recorder.emit(inputEvent(undefined, "interactive"), ctx);
		assert.equal(admitLetterToTask(letter(), "short", false), undefined);
	});
});

/**
 * Run a child receiver in its own process, as a launch, a resume, or a
 * timeout wrap-up does: session start, then each step. A "send" step prints
 * the receipt's verdict, or the reason for a drop.
 */
async function receiverProcess(
	sessionFile: string,
	steps: string[],
	options: { wrapUp?: boolean } = {},
): Promise<string[]> {
	const moduleUrl = (path: string) => JSON.stringify(new URL(path, REPO_ROOT).href);

	const script = `
import { installMessageReceiver } from ${moduleUrl("src/runtime/message-receiver.ts")};
import { createLetterId, inboxPathForSession, takeReceipt, writeLetter } from ${moduleUrl("src/session/inbox.ts")};
import { ExtensionRecorder } from ${moduleUrl("test/support/extension-recorder.ts")};
import { extensionContext } from ${moduleUrl("test/support/extension-context.ts")};
const [sessionFile, parentInbox, wrapUp, ...steps] = process.argv.slice(1);
const env = { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: parentInbox };
if (wrapUp === "wrap-up") env.PI_SUBAGENT_TIMEOUT_WRAP_UP = "1";
const recorder = new ExtensionRecorder();
installMessageReceiver(recorder.api, env, { pollIntervalMs: 20 });
// The run is inside Pi's agent loop, which has a live abort signal.
const ctx = extensionContext({ mode: "print", hasUI: false, cwd: "/repo", isIdle: () => false, signal: new AbortController().signal });
const inbox = inboxPathForSession(sessionFile);
recorder.emit({ type: "session_start", reason: "startup" }, ctx);
// The child's print-mode run: busy, and positively running.
recorder.emit({ type: "agent_start" }, ctx);
for (const step of steps) {
	if (step === "new task") recorder.emit({ type: "input", text: "the task", source: "interactive" }, ctx);
	if (step === "send") {
		const id = createLetterId();
		writeLetter(inbox, { id, kind: "note", body: "Step " + id, replyTo: undefined, sentAt: Date.now(), from: { inbox: parentInbox, name: "root", agent: "", cwd: "/repo" } });
		let receipt;
		while (!(receipt = takeReceipt(inbox, id))) await new Promise((resolve) => setTimeout(resolve, 5));
		console.log(receipt.verdict === "dropped" ? receipt.detail : receipt.verdict);
	}
}
recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);`;

	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PI_SUBAGENT_")));

	const { stdout } = await execFileAsync(
		process.execPath,
		["--input-type=module", "--eval", script, sessionFile, PARENT.inbox, options.wrapUp ? "wrap-up" : "", ...steps],
		{ cwd: REPO_ROOT.pathname, env },
	);

	return stdout.split("\n").filter((line) => line.length > 0);
}
