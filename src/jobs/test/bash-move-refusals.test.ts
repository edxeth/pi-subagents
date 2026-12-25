import { describe, it } from "node:test";
import { closeJobAdmission, listJobs, reopenJobAdmission } from "../background-jobs.ts";
import { listForegroundCalls, moveForegroundCall } from "../../child-state/foreground-bash-calls.ts";
import { assert, waitUntil } from "../../../test/support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const WAIT_MS = 10_000;

const PARENT = { by: "parent" as const, parent: "root" };

void describe("a move that cannot commit leaves the call in the foreground (ADR 0011)", () => {
	void it("refuses a move of a call that already ended, and its own result reaches the model unchanged", async (t) => {
		const h = await movableBashSession(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go", 4))] : done(),
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);
		h.release("go");
		await prompting;

		const moved = await moveForegroundCall({
			callId: call.callId,
			runId: call.runId,
			invocation: call.invocation,
			actor: PARENT,
		});

		assert.deepEqual(moved, { moved: false, reason: "that bash call is no longer running" });
		const result = h.results().find((seen) => seen.id === "call-1");

		assert.equal(result?.isError, true);
		assert.match(result?.text ?? "", /finished\n+Command exited with code 4$/);
		assert.deepEqual(listJobs(), [], "no job for a command that ended in the foreground");
	});

	void it("refuses a stale request after the call ended and another started, and leaves the new call running", async (t) => {
		const h = await movableBashSession(t, (_request, index) =>
			index === 0
				? [bashCall("call-1", waitingCommand("first"))]
				: index === 1
					? [bashCall("call-2", waitingCommand("second"))]
					: done(),
		);

		const prompting = h.session.prompt("Run them.");
		const [first] = await h.running();

		assert.ok(first);
		h.release("first");
		await waitUntil(() => listForegroundCalls()[0]?.callId === "call-2", "the second call", WAIT_MS);

		const stale = await moveForegroundCall({
			callId: first.callId,
			runId: first.runId,
			invocation: first.invocation,
			actor: PARENT,
		});

		assert.deepEqual(stale, { moved: false, reason: "that bash call is no longer running" });
		assert.equal(listForegroundCalls()[0]?.callId, "call-2", "the new call still runs in the foreground");
		h.release("second");
		await prompting;
		assert.equal(h.results().find((seen) => seen.id === "call-2")?.text, "started\nfinished\n");
		assert.deepEqual(listJobs(), []);
	});

	void it("refuses a move when the job cannot be admitted, and Escape still stops the command", async (t) => {
		const h = await movableBashSession(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("never"))] : done(),
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);
		closeJobAdmission();
		t.after(reopenJobAdmission);

		const moved = await moveForegroundCall({
			callId: call.callId,
			runId: call.runId,
			invocation: call.invocation,
			actor: PARENT,
		});

		assert.equal(moved.moved, false);
		assert.match(
			moved.moved ? "" : moved.reason,
			/^the job could not be admitted: Not started: this session is ending/,
		);
		assert.equal(listForegroundCalls()[0]?.callId, call.callId, "the call is still in the foreground");
		await h.session.abort();
		await prompting;
		const aborted = h.session.messages.find((message) => message.role === "toolResult");

		assert.ok(aborted?.role === "toolResult");
		assert.equal(aborted.isError, true);
		assert.match(
			aborted.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
			/Command aborted/,
		);
		assert.deepEqual(listJobs(), [], "the failed move left no job behind");
	});
});
