import {
	currentRunId,
	type MoveCommitter,
	type MoveOutcome,
	registerForegroundCall,
	setBashUnavailable,
} from "../../foreground-bash-calls.ts";
import type { ParentMessageSink } from "../../../messaging/parent-delivery.ts";
import { afterEach, assert, describe, it } from "../../../../test/support/index.ts";
import { type MoveDeps, moveForegroundRow } from "../foreground-move-route.ts";
import { OPERATOR_MESSAGE_TYPE } from "../job-message-route.ts";
import { ownJobs } from "../jobs-source.ts";
import { resetRuntimeSlots } from "../../../../test/support/runtime-slots.ts";

const MOVED: MoveOutcome = {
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

function ownRow(outcome: MoveOutcome) {
	resetRuntimeSlots("foregroundBash");
	setBashUnavailable(undefined);

	const committer: MoveCommitter = { prepare: async () => {}, commit: () => outcome };

	registerForegroundCall(
		{ callId: "call-1", runId: currentRunId(), command: "npm test", startedAt: 0, parentId: undefined },
		committer,
	);
	const [row] = ownJobs();

	assert.ok(row);

	return row;
}

function recordingSink() {
	const sent: Array<Parameters<ParentMessageSink["sendMessage"]>> = [];
	const sink: ParentMessageSink = { sendMessage: (...args) => void sent.push(args) };

	return { sent, sink };
}

const NEVER_A_PARENT_LETTER: MoveDeps["letters"] = async () => {
	throw new Error("a note with this session's move is never a parent letter");
};

function lettersThatFail() {
	return NEVER_A_PARENT_LETTER;
}

void describe("the operator's note with a move of this session's call reaches its agent once, whole (review F6)", () => {
	afterEach(() => resetRuntimeSlots("foregroundBash"));

	void it("is steered to this session once, whole, also past the 500 bytes the call's text quotes", async () => {
		const note = `${"é".repeat(400)} look at the lock`;
		const { sent, sink } = recordingSink();
		const result = await moveForegroundRow(ownRow(MOVED), note, { letters: lettersThatFail(), sink });

		assert.deepEqual(result, { kind: "sent", text: "Moved to the background: job j-1a2b", jobId: "j-1a2b" });
		assert.equal(sent.length, 1);
		const [message, options] = sent[0] ?? [];

		assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
		assert.equal(message?.customType, OPERATOR_MESSAGE_TYPE);
		assert.deepEqual(message?.details, { id: "j-1a2b", text: note });
		assert.equal(
			message?.content,
			`The operator, about job j-1a2b (your bash call call-1, moved to the background): ${note}`,
		);
	});

	void it("is not sent without a note or when the move is refused", async () => {
		const { sent, sink } = recordingSink();

		await moveForegroundRow(ownRow(MOVED), "", { letters: lettersThatFail(), sink });

		const refused = await moveForegroundRow(ownRow({ moved: false, reason: "that bash call already ended" }), "x", {
			letters: lettersThatFail(),
			sink,
		});

		assert.equal(refused.text, "Not moved: that bash call already ended");
		assert.deepEqual(sent, []);
	});

	void it("reports a steer that fails after the move as a lost note beside the move, never as Not moved", async () => {
		const sink: ParentMessageSink = {
			sendMessage: () => {
				throw new Error("the session ended");
			},
		};

		const result = await moveForegroundRow(ownRow(MOVED), "note", { letters: undefined, sink });

		assert.deepEqual(result, {
			kind: "error",
			text: "Moved to the background: job j-1a2b; the note was not delivered: the session ended",
			jobId: "j-1a2b",
		});
	});

	void it("moves nothing with a note when this session has no way to deliver it", async () => {
		let commits = 0;
		const row = ownRow(MOVED);

		resetRuntimeSlots("foregroundBash");
		setBashUnavailable(undefined);
		registerForegroundCall(
			{ callId: "call-1", runId: currentRunId(), command: "npm test", startedAt: 0, parentId: undefined },
			{ prepare: async () => {}, commit: () => (commits++, MOVED) },
		);

		assert.deepEqual(await moveForegroundRow(row, "note", { letters: undefined }), {
			kind: "error",
			text: "Not moved: this session cannot take the note",
		});
		assert.equal(commits, 0);
	});
});
