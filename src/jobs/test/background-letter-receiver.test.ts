import { describe, it } from "node:test";
import { findJob, listJobs } from "../background-jobs.ts";
import { listForegroundCalls } from "../../child-state/foreground-bash-calls.ts";
import { assert, waitUntil } from "../../../test/support/index.ts";
import { backgroundLetterChild } from "../../../test/support/background-letter-child.ts";
import { bashCall, codemodeCall, done, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const WAIT_MS = 10_000;

const TRUST = "From your parent: this can change your task.";

const stall = { type: "toolCall" as const, id: "call-1", name: "stall", arguments: {} };

void describe("a child's receiver acts on a background letter by its state (plan section 3, review F1/F2)", () => {
	void it("moves the one running bash call, puts the note in its result and delivers the note once as a parent letter", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done(),
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);
		await h.output(call.callId, "started");
		const sent = h.send({ body: "this build hangs, look at the log" });
		const receipt = await h.receipt(sent.id);

		assert.match(receipt.detail, /^moving its bash call to the background \(running bash for \d+s\)$/);
		const moved = await h.moveReceipt(sent.id);

		assert.ok(moved.kind === "moved", JSON.stringify(moved));
		assert.equal(moved.callId, "call-1");
		await prompting;
		const result = h.results().find((seen) => seen.id === "call-1");

		assert.match(result?.text ?? "", /^bash: your parent \(root\) moved this command to the background after/);
		assert.ok(result?.text.includes(`Your parent's note: "this build hangs, look at the log"`), result?.text);
		const letters = h.letterMessages();

		assert.equal(letters.length, 1, "the note reaches the model once as a letter");
		assert.ok(JSON.stringify(h.requests[1]).includes(TRUST), "at the next boundary, in the request after the call");
		assert.ok(letters[0]?.includes(TRUST), letters[0]);
		assert.ok(letters[0]?.includes("this build hangs, look at the log"));
		const { jobId } = moved;

		assert.equal(findJob(jobId)?.state, "running");
		h.release("go");
		await waitUntil(() => findJob(jobId)?.state === "exited", "the job's end", WAIT_MS);
	});

	void it("moves nothing when several bash calls run, lists them, and delivers the note as a request", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("one")), bashCall("call-2", waitingCommand("two"))] : done(),
		);

		const prompting = h.session.prompt("Run both.");

		await h.running(2);
		const sent = h.send({ body: "move it" });
		const { reason, delivery } = await h.notMoved(sent.id);

		assert.match(reason, /^2 bash calls run: echo started; .* \(\d+s\), echo started; .* \(\d+s\)$/);
		assert.match(delivery, /^running bash for \d+s$/);
		await h.passes(3);
		assert.equal(listForegroundCalls().length, 2, "both calls still run in the foreground");
		assert.deepEqual(listJobs(), []);
		h.release("one");
		h.release("two");
		await prompting;
		assert.equal(h.letterMessages().length, 1);
	});

	void it("moves nothing while another tool runs, names that call, and delivers the note as a request", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) => (index === 0 ? [stall] : done()));
		const prompting = h.session.prompt("Stall.");

		await waitUntil(() => h.session.isStreaming && h.requests.length === 1, "the stall call", WAIT_MS);
		await h.passes(2);
		const sent = h.send({ body: "move it" });
		const { reason } = await h.notMoved(sent.id);

		assert.match(reason, /^no bash call of its run is running \(running stall for \d+s\)$/);
		h.release("stall-go");
		await prompting;
		assert.equal(h.letterMessages().length, 1, "the note arrives at the next boundary");
		assert.deepEqual(listJobs(), []);
	});

	void it("delivers the note to an idle child as a request that starts a turn", async (t) => {
		const h = await backgroundLetterChild(t, () => done());

		await h.session.prompt("First.");
		const before = h.requests.length;
		const sent = h.send({ body: "move it" });

		assert.deepEqual(await h.notMoved(sent.id), {
			reason: "it was not running a call",
			delivery: "idle; this request starts a turn",
		});
		await waitUntil(() => h.requests.length === before + 1, "the turn the note starts", WAIT_MS);
		await h.session.waitForIdle();
		assert.equal(h.letterMessages().length, 1);
	});

	void it("delivers the note as a request to a pi -p child that holds its run for a moved job", async (t) => {
		const h = await backgroundLetterChild(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			{ mode: "print" },
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		const first = h.send({ body: "" });

		assert.equal((await h.moveReceipt(first.id)).kind, "moved");
		await waitUntil(() => h.requests.length === 2, "the model's answer after the move", WAIT_MS);
		await h.passes(2);
		const sent = h.send({ body: "when it ends, report the log" });
		const { reason } = await h.notMoved(sent.id);

		assert.equal(reason, "it was not running a call");
		h.release("go");
		await prompting;
		assert.equal(h.letterMessages().length, 1);
	});

	void it("wakes nobody for a letter without text that finds nothing to move", async (t) => {
		const h = await backgroundLetterChild(t, () => done());

		await h.session.prompt("First.");
		const before = h.requests.length;
		const sent = h.send({ body: "" });

		assert.deepEqual(await h.notMoved(sent.id), {
			reason: "it was not running a call",
			delivery: "the letter has no text, so nothing was delivered",
		});
		await h.passes(3);
		assert.equal(h.requests.length, before, "no turn started");
		assert.deepEqual(h.letterMessages(), []);
	});

	void it("moves a call for a letter without text, and delivers no empty letter", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done(),
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		const sent = h.send({ body: "" });
		const moved = await h.moveReceipt(sent.id);

		assert.ok(moved.kind === "moved");
		await prompting;
		assert.ok(!h.results()[0]?.text.includes("note"), h.results()[0]?.text);
		assert.deepEqual(h.letterMessages(), []);
	});

	void it("moves only once per letter: the next call of the run stays in the foreground", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0
				? [bashCall("call-1", waitingCommand("first"))]
				: index === 1
					? [bashCall("call-2", waitingCommand("second"))]
					: done(),
		);

		const prompting = h.session.prompt("Run them.");

		await h.running();
		const sent = h.send({ body: "move the first" });

		assert.equal((await h.moveReceipt(sent.id)).kind, "moved");
		await waitUntil(() => listForegroundCalls()[0]?.callId === "call-2", "the second call", WAIT_MS);
		await h.passes(3);
		assert.equal(listForegroundCalls()[0]?.callId, "call-2", "the second call was not moved");
		assert.equal(listJobs().length, 1);

		const retry = h.send({ body: "move the first", sentAt: sent.sentAt - 1 });

		assert.match((await h.receipt(retry.id)).detail, /duplicate/, "a retry sent before the first was handled");
		h.release("second");
		h.release("first");
		await prompting;
		assert.equal(h.letterMessages().length, 1);
	});

	void it("moves the call that runs then for the same text sent again after the first letter was handled", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0
				? [bashCall("call-1", waitingCommand("first"))]
				: index === 1
					? [bashCall("call-2", waitingCommand("second"))]
					: done(),
		);

		const prompting = h.session.prompt("Run them.");

		await h.running();
		const first = h.send({ body: "move it" });

		assert.equal((await h.moveReceipt(first.id)).kind, "moved");
		await waitUntil(() => listForegroundCalls()[0]?.callId === "call-2", "the second call", WAIT_MS);
		const again = h.send({ body: "move it" });
		const moved = await h.moveReceipt(again.id);

		assert.ok(moved.kind === "moved", JSON.stringify(moved));
		assert.equal(moved.callId, "call-2");
		await prompting;
		h.release("first");
		h.release("second");
		await waitUntil(() => listJobs().every((job) => job.state === "exited"), "both jobs' end", WAIT_MS);
	});

	void it("delivers the note at the next boundary also when a script swallowed the moved call's error", async (t) => {
		const command = JSON.stringify(waitingCommand("go"));

		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0
				? [codemodeCall("call-1", `try { await tools.bash({ command: ${command} }); } catch {} return "swallowed";`)]
				: done(),
		);

		const prompting = h.session.prompt("Run the script.");
		const [call] = await h.running();

		assert.ok(call);
		await h.output(call.callId, "started");
		const sent = h.send({ body: "keep the log, start the tests" });

		const moved = await h.moveReceipt(sent.id);

		assert.ok(moved.kind === "moved" && moved.nested, JSON.stringify(moved));
		await prompting;
		const script = h.results().find((seen) => seen.id === "call-1")?.text ?? "";

		assert.match(script, /\nswallowed$/);
		assert.ok(!script.includes("keep the log"), "the script's result does not carry the note");
		const letters = h.letterMessages();

		assert.equal(letters.length, 1);
		assert.ok(letters[0]?.includes("keep the log, start the tests"));
		assert.ok(JSON.stringify(h.requests[1]).includes("keep the log, start the tests"), "in the next request");
		assert.ok(letters[0]?.includes(TRUST));
		h.release("go");
	});

	void it("moves the one call a letter names, also when several run, and leaves the others in the foreground", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("one")), bashCall("call-2", waitingCommand("two"))] : done(),
		);

		const prompting = h.session.prompt("Run both.");
		const calls = await h.running(2);
		const second = calls.find((call) => call.callId === "call-2");

		assert.ok(second);
		const sent = h.send({ body: "", origin: "operator", target: { callId: "call-2", invocation: second.invocation } });
		const moved = await h.moveReceipt(sent.id);

		assert.ok(moved.kind === "moved", JSON.stringify(moved));
		assert.equal(moved.callId, "call-2");
		assert.deepEqual(
			listForegroundCalls().map((call) => call.callId),
			["call-1"],
		);
		h.release("one");
		h.release("two");
		await prompting;
	});

	void it("moves nothing for a letter whose named call ended while another runs, and never falls back to that one", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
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
		const stale = h.send({ body: "", target: { callId: "call-1", invocation: first.invocation } });

		assert.deepEqual(await h.notMoved(stale.id), {
			reason: "that bash call is no longer running",
			delivery: "the letter has no text, so nothing was delivered",
		});
		const otherInvocation = h.send({ body: "", target: { callId: "call-2", invocation: first.invocation } });

		assert.equal(
			(await h.notMoved(otherInvocation.id)).reason,
			"that bash call is no longer running",
			"the invocation must match",
		);
		await h.passes(2);
		assert.equal(listForegroundCalls()[0]?.callId, "call-2", "the running call stays in the foreground");
		assert.deepEqual(listJobs(), []);
		h.release("second");
		await prompting;
	});

	void it("drops a letter whose target names a call id with an empty invocation, and moves nothing (review F3)", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done(),
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		const sent = h.send({ body: "", target: { callId: "call-1", invocation: "" } });

		assert.equal((await h.receipt(sent.id)).verdict, "dropped");
		await h.passes(2);
		assert.deepEqual(listJobs(), [], "the call stays in the foreground");
		h.release("go");
		await prompting;
	});

	void it("names the operator for a letter its parent's runtime marked as the operator's, with the parent's trust envelope", async (t) => {
		const h = await backgroundLetterChild(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done(),
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		const sent = h.send({ body: "from the overlay", origin: "operator" });

		assert.equal((await h.moveReceipt(sent.id)).kind, "moved");
		await prompting;
		const text = h.results()[0]?.text ?? "";

		assert.match(text, /^bash: the operator moved this command to the background/);
		assert.ok(text.includes(`Operator's note: "from the overlay"`), text);
		assert.ok(h.letterMessages()[0]?.includes(TRUST));
		h.release("go");
	});
});
