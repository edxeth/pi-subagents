import { describe, it } from "node:test";
import { listJobs } from "../background-jobs.ts";
import { listForegroundCalls } from "../../child-state/foreground-bash-calls.ts";
import { readChildStateSidecar } from "../../child-state/child-state-sidecar.ts";
import { assert, waitUntil } from "../../../test/support/index.ts";
import { backgroundLetterChild } from "../../../test/support/background-letter-child.ts";
import { bashCall, done, type ModelScript, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const WAIT_MS = 10_000;

const sameIdTwice: ModelScript = (_request, index) =>
	index === 0
		? [bashCall("call-1", waitingCommand("first"))]
		: index === 1
			? [bashCall("call-1", waitingCommand("second"))]
			: done();

async function laterCall(first: { invocation: string }) {
	await waitUntil(
		() => listForegroundCalls().some((call) => call.callId === "call-1" && call.invocation !== first.invocation),
		"the later call with the same id",
		WAIT_MS,
	);
}

void describe("a background letter moves the invocation its sender saw, never a later call (review F3)", () => {
	void it("moves nothing for a letter without a target that was sent before the call that runs now started", async (t) => {
		const h = await backgroundLetterChild(t, sameIdTwice);
		const prompting = h.session.prompt("Run them.");
		const [first] = await h.running();

		assert.ok(first);
		const sentAt = Date.now();

		h.release("first");
		await laterCall(first);
		const late = h.send({ body: "", sentAt });

		assert.deepEqual(await h.notMoved(late.id), {
			reason: "the bash call that runs now started after the letter was sent",
			delivery: "the letter has no text, so nothing was delivered",
		});
		await h.passes(2);
		assert.deepEqual(listJobs(), [], "the later call stays in the foreground");

		const fresh = h.send({ body: "" });

		assert.equal((await h.moveReceipt(fresh.id)).kind, "moved", "a letter sent while it runs moves it");
		h.release("second");
		await prompting;
		await waitUntil(() => listJobs().every((job) => job.state !== "running"), "the moved job's end", WAIT_MS);
	});

	void it("moves nothing for a target whose recorded invocation belongs to the earlier call with that id", async (t) => {
		const h = await backgroundLetterChild(t, sameIdTwice, { recordState: true });
		const prompting = h.session.prompt("Run them.");
		const [first] = await h.running();

		assert.ok(first);
		let recorded: string | undefined;

		const recordedInvocation = () => {
			const read = readChildStateSidecar(h.sessionFile);
			const tool = read.kind === "ok" ? read.state.runningTools.find((entry) => entry.id === "call-1") : undefined;

			return tool?.movable;
		};

		await waitUntil(
			() => (recorded = recordedInvocation()) !== undefined,
			"the overlay's row in the state file",
			WAIT_MS,
		);
		assert.ok(recorded !== undefined);
		h.release("first");
		await laterCall(first);
		const stale = h.send({ body: "", origin: "operator", target: { callId: "call-1", invocation: recorded } });

		assert.equal((await h.notMoved(stale.id)).reason, "that bash call is no longer running");
		await h.passes(2);
		assert.deepEqual(listJobs(), [], "the later call stays in the foreground");

		let later: string | undefined;

		await waitUntil(
			() => (later = recordedInvocation()) !== undefined && later !== recorded,
			"the later call's row",
			WAIT_MS,
		);
		assert.ok(later !== undefined);
		const current = h.send({ body: "", origin: "operator", target: { callId: "call-1", invocation: later } });

		assert.equal(
			(await h.moveReceipt(current.id)).kind,
			"moved",
			"the target with the later call's invocation moves it",
		);
		h.release("second");
		await prompting;
		await waitUntil(() => listJobs().every((job) => job.state !== "running"), "the moved job's end", WAIT_MS);
	});
});
