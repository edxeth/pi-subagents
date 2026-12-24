import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	currentRunId,
	type MoveRequest,
	noteRunStart,
	registerForegroundCall,
	setBashUnavailable,
} from "../../foreground-bash-calls.ts";
import type { CheckedLetter } from "../../../messaging/letter-sender-bridge.ts";
import type { SendReceipt } from "../../../messaging/message-sender.ts";
import type { ParentMessageSink } from "../../../messaging/parent-delivery.ts";
import { movingState, notMovedState } from "../../../messaging/receipt-state.ts";
import type { ChildRunningTool, ChildStateRead } from "../../../child-state/child-state-sidecar.ts";
import { writeMoveReceipt } from "../../../messaging/inbox.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { childStateFixture } from "../../../../test/support/observation-sessions.ts";
import { type MoveDeps, moveForegroundRow } from "../foreground-move-route.ts";
import { ownJobs } from "../jobs-source.ts";
import type { ListedJob } from "../jobs-tree.ts";
import { job, owner } from "./jobs-overlay.fixture.ts";
import { resetRuntimeSlots } from "../../../../test/support/runtime-slots.ts";

const QUICK = { timeoutMs: 50, pollMs: 5 };

const INVOCATION = "0123456789abcdef0123456789abcdef";

function childCall(id: string, jobOwner: ListedJob["owner"]) {
	return {
		...job(id, "running", 0, jobOwner),
		title: undefined,
		foreground: { callId: id, runId: undefined, nested: false, invocation: INVOCATION },
	};
}

function bashTool(id: string, movable: boolean) {
	const tool: ChildRunningTool = { id, name: "bash", args: '{"command":"npm test"}', startedAt: 0 };

	if (movable) tool.movable = INVOCATION;

	return tool;
}

function stateWith(tools: ChildRunningTool[]) {
	return () => ({ kind: "ok", raw: "", state: childStateFixture({ runningTools: tools }) }) satisfies ChildStateRead;
}

function letters(receipt: Omit<SendReceipt, "messageId">, onSend?: (id: string) => void) {
	const sent: CheckedLetter[] = [];

	const send: MoveDeps["letters"] = async (letter) => {
		sent.push(letter);
		onSend?.("m-0000aaaa");

		return { receipt: { ...receipt, messageId: "m-0000aaaa" } };
	};

	return { sent, send };
}

function childInbox() {
	const inbox = join(createTestDir(), "inbox");

	mkdirSync(inbox, { recursive: true });

	return { ...owner("worker", 1), inbox };
}

void describe("a move from the /jobs overlay", () => {
	afterEach(() => resetRuntimeSlots("foregroundBash"));

	void it("moves this session's call through the registry with the operator as actor, naming the call id, run and invocation the row showed", async () => {
		resetRuntimeSlots("foregroundBash");
		setBashUnavailable(undefined);
		const requests: MoveRequest[] = [];

		registerForegroundCall(
			{ callId: "call-1", runId: currentRunId(), command: "npm test", startedAt: 0, parentId: undefined },
			{
				prepare: async () => {},
				commit: (request) => {
					requests.push(request);

					return {
						moved: true,
						callId: "call-1",
						jobId: "j-1a2b",
						command: "npm test",
						ranMs: 5,
						logPath: "/l",
						nested: false,
						otherCalls: [],
						stoppable: true,
					};
				},
			},
		);
		const [row] = ownJobs();

		assert.ok(row?.foreground);
		const steered: Array<Parameters<ParentMessageSink["sendMessage"]>> = [];
		const sink: ParentMessageSink = { sendMessage: (...args) => void steered.push(args) };
		const result = await moveForegroundRow(row, "look at the lock", { letters: undefined, sink });

		assert.deepEqual(requests, [
			{
				callId: "call-1",
				runId: currentRunId(),
				invocation: row.foreground.invocation,
				actor: { by: "operator" },
				note: "look at the lock",
			},
		]);
		assert.equal(steered.length, 1, "the note is steered once (review F6)");
		assert.deepEqual(result, { kind: "sent", text: "Moved to the background: job j-1a2b", jobId: "j-1a2b" });
	});

	void it("moves nothing for a stale row of this session, whose run has ended, and says so", async () => {
		resetRuntimeSlots("foregroundBash");
		setBashUnavailable(undefined);
		let commits = 0;

		registerForegroundCall(
			{ callId: "call-1", runId: currentRunId(), command: "npm test", startedAt: 0, parentId: undefined },
			{ prepare: async () => {}, commit: () => ({ moved: false, reason: String(++commits) }) },
		);
		const [row] = ownJobs();

		assert.ok(row);
		noteRunStart();
		const result = await moveForegroundRow(row, "", { letters: undefined });

		assert.deepEqual(result, { kind: "error", text: "Not moved: that bash call is no longer running" });
		assert.equal(commits, 0);
	});

	void it("sends a direct child a background letter with the operator's origin and the note as its body, and reports the move receipt", async () => {
		const member = childInbox();

		const { sent, send } = letters({ verdict: "accepted", text: "ok", state: movingState([]) }, (id) =>
			writeMoveReceipt(member.inbox, id, {
				moved: true,
				callId: "call-1",
				jobId: "j-77",
				command: "npm test",
				ranMs: 5,
				nested: false,
				otherCalls: [],
				stoppable: true,
			}),
		);

		const result = await moveForegroundRow(childCall("call-1", member), "the lock hangs", {
			letters: send,
			readState: stateWith([bashTool("call-1", true)]),
			receiptWait: QUICK,
		});

		assert.deepEqual(sent, [
			{
				to: "m-worker",
				body: "the lock hangs",
				kind: "background",
				origin: "operator",
				target: { callId: "call-1", invocation: INVOCATION },
			},
		]);
		assert.deepEqual(result, { kind: "sent", text: "Moved worker's call to the background: job j-77", jobId: "j-77" });
	});

	void it("reports a child's refusal, a queued letter, a dropped one and a missing move receipt as the receipt says", async () => {
		const member = childInbox();
		const row = childCall("call-1", member);
		const readState = stateWith([bashTool("call-1", true)]);

		const outcomes = [
			[
				{ verdict: "accepted", text: "ok", state: notMovedState("2 bash calls run: a, b", "delivered as a request") },
				"Not moved: 2 bash calls run: a, b",
			],
			[{ verdict: "queued", text: "queued" }, "Queued for worker"],
			[{ verdict: "dropped", text: "worker could not read it." }, "Not moved: worker could not read it."],
			[
				{ verdict: "accepted", text: "ok", state: movingState([]) },
				"Not confirmed: worker reported no move within 10 s; look for worker's job before you move it again",
			],
		] satisfies Array<[Omit<SendReceipt, "messageId">, string]>;

		for (const [receipt, text] of outcomes) {
			// oxlint-disable-next-line no-await-in-loop -- Each case is one send.
			const result = await moveForegroundRow(row, "", {
				letters: letters(receipt).send,
				readState,
				receiptWait: QUICK,
			});

			assert.equal(result.text, text);
		}

		writeMoveReceipt(member.inbox, "m-0000aaaa", { moved: false, reason: "that bash call already ended" });

		const late = await moveForegroundRow(row, "", {
			letters: letters({ verdict: "accepted", text: "ok", state: movingState([]) }).send,
			readState,
			receiptWait: QUICK,
		});

		assert.deepEqual(late, { kind: "error", text: "Not moved: that bash call already ended" });
	});

	void it("sends nothing for a child row whose call no longer runs, and names the row's call as the letter's target when the child runs several movable calls (review F1)", async () => {
		const member = childInbox();
		const row = childCall("call-1", member);
		const { sent, send } = letters({ verdict: "accepted", text: "ok" });

		const gone = await moveForegroundRow(row, "", { letters: send, readState: stateWith([bashTool("call-9", true)]) });

		const unmarked = await moveForegroundRow(row, "", {
			letters: send,
			readState: stateWith([bashTool("call-1", false)]),
		});

		const several = await moveForegroundRow(row, "", {
			letters: send,
			readState: stateWith([bashTool("call-1", true), bashTool("call-2", true)]),
		});

		assert.equal(gone.text, "Not moved: that bash call is no longer running");
		assert.equal(unmarked.text, "Not moved: that bash call is no longer running");
		assert.equal(several.kind, "error", "the fixture's receipt names no move");
		assert.deepEqual(sent, [
			{
				to: "m-worker",
				body: "",
				kind: "background",
				origin: "operator",
				target: { callId: "call-1", invocation: INVOCATION },
			},
		]);
	});

	void it("refuses a deeper member's call without sending: only its direct parent can move a command", async () => {
		const { sent, send } = letters({ verdict: "accepted", text: "ok" });
		const deeper = childCall("call-1", { ...owner("seed", 2, "lead"), inbox: "/inboxes/seed" });

		const result = await moveForegroundRow(deeper, "", {
			letters: send,
			readState: stateWith([bashTool("call-1", true)]),
		});

		assert.deepEqual(result, { kind: "error", text: "Not moved: only its direct parent can move a command" });
		assert.deepEqual(sent, []);
	});
});
