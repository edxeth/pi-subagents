import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SendReceipt } from "../../../messaging/message-sender.ts";
import { movingState } from "../../../messaging/receipt-state.ts";
import type { ChildStateRead } from "../../../child-state/child-state-sidecar.ts";
import { writeMoveReceipt } from "../../../messaging/inbox.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { childStateFixture } from "../../../../test/support/observation-sessions.ts";
import { type MoveDeps, moveForegroundRow } from "../foreground-move-route.ts";
import type { ListedJob } from "../jobs-tree.ts";
import { job, owner } from "./jobs-overlay.fixture.ts";

const QUICK_MS = 50;

const LETTER_ID = "m-0000aaaa";

function movedReceipt(jobId: string, stoppable: boolean) {
	return {
		moved: true as const,
		callId: "call-1",
		jobId,
		command: "make",
		ranMs: 5,
		nested: false,
		otherCalls: [],
		stoppable,
	};
}

function childRow() {
	const inbox = join(createTestDir(), "inbox");

	mkdirSync(inbox, { recursive: true });

	return {
		...job("call-1", "running", 0, { ...owner("worker", 1), inbox }),
		title: undefined,
		foreground: { callId: "call-1", runId: undefined, nested: false, invocation: "0123456789abcdef0123456789abcdef" },
	} satisfies ListedJob;
}

function inboxOf(row: ListedJob) {
	if (row.owner.kind !== "member") throw new Error("a member's row");

	return row.owner.inbox;
}

const READ_STATE = () =>
	({
		kind: "ok",
		raw: "",
		state: childStateFixture({
			runningTools: [
				{
					id: "call-1",
					name: "bash",
					args: '{"command":"make"}',
					startedAt: 0,
					movable: "0123456789abcdef0123456789abcdef",
				},
			],
		}),
	}) satisfies ChildStateRead;

function moving(onSend?: () => void) {
	const letters: MoveDeps["letters"] = async () => {
		onSend?.();

		return {
			receipt: { verdict: "accepted", text: "ok", state: movingState([]), messageId: LETTER_ID } satisfies SendReceipt,
		};
	};

	return letters;
}

function failing(message: string) {
	const letters: MoveDeps["letters"] = async () => {
		throw new Error(message);
	};

	return letters;
}

void describe("the result line of a move of a direct child's call says only what is established (review F5, F12)", () => {
	void it("says Not moved for a refusal before the letter is written, and Not confirmed for a failure that may come after", async () => {
		const row = childRow();

		assert.deepEqual(
			await moveForegroundRow(row, "", {
				letters: async () => ({ refusal: "worker has ended." }),
				readState: READ_STATE,
			}),
			{ kind: "error", text: "Not moved: worker has ended." },
		);
		assert.deepEqual(
			await moveForegroundRow(row, "", { letters: failing("Unreadable message receipt: /r"), readState: READ_STATE }),
			{
				kind: "error",
				text: "Not confirmed: Unreadable message receipt: /r; look for worker's job before you move it again",
			},
		);
	});

	void it("says Not confirmed when the move receipt cannot be read, never Not moved", async () => {
		const row = childRow();
		const receipts = join(inboxOf(row), "receipts");

		const letters = moving(() => {
			mkdirSync(receipts, { recursive: true });
			writeFileSync(join(receipts, `${LETTER_ID}.moved.json`), "[1]\n");
		});

		const result = await moveForegroundRow(row, "", { letters, readState: READ_STATE, receiptTimeoutMs: QUICK_MS });

		assert.equal(result.kind, "error");
		assert.match(result.text, /^Not confirmed: its move receipt could not be read: Unreadable move receipt: /);
	});

	void it("says Not confirmed for a receipt without a verdict or a moved one without its facts, never Not moved or a job id it does not hold (review F5)", async () => {
		for (const partial of [{}, { moved: true }, { moved: true, jobId: "j-9" }, { moved: false }]) {
			const row = childRow();
			const receipts = join(inboxOf(row), "receipts");

			const letters = moving(() => {
				mkdirSync(receipts, { recursive: true });
				writeFileSync(join(receipts, `${LETTER_ID}.moved.json`), JSON.stringify(partial));
			});

			// oxlint-disable-next-line no-await-in-loop -- Each case is one move.
			const result = await moveForegroundRow(row, "", { letters, readState: READ_STATE, receiptTimeoutMs: QUICK_MS });

			assert.equal(result.kind, "error");
			assert.match(result.text, /^Not confirmed: its move receipt could not be read: /, JSON.stringify(partial));
			assert.equal("jobId" in result, false);
		}
	});

	void it("does not claim a 10 s wait when the overlay's signal ended the wait early (review F5)", async () => {
		const stopped = new AbortController();

		stopped.abort();

		const result = await moveForegroundRow(childRow(), "", {
			letters: moving(),
			readState: READ_STATE,
			receiptTimeoutMs: QUICK_MS,
			signal: stopped.signal,
		});

		assert.deepEqual(result, {
			kind: "error",
			text: "Not confirmed: the wait stopped before worker reported a move; look for worker's job before you move it again",
		});
	});

	void it("says that nobody can stop the moved job when the child has no exec_command", async () => {
		const results = [];

		for (const stoppable of [false, true]) {
			const row = childRow();
			const letters = moving(() => writeMoveReceipt(inboxOf(row), LETTER_ID, movedReceipt("j-9", stoppable)));

			// oxlint-disable-next-line no-await-in-loop -- Each case is one move.
			results.push(await moveForegroundRow(row, "", { letters, readState: READ_STATE, receiptTimeoutMs: QUICK_MS }));
		}

		assert.deepEqual(results, [
			{
				kind: "sent",
				text: "Moved, cannot be stopped: job j-9 of worker, which has no exec_command; it ends by itself, at its own timeout, or with worker",
				jobId: "j-9",
			},
			{ kind: "sent", text: "Moved worker's call to the background: job j-9", jobId: "j-9" },
		]);
	});
});
