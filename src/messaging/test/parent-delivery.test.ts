import { afterEach, describe, it } from "node:test";
import { parentMessageSink, resumeParentDelivery, suspendParentDelivery } from "../parent-delivery.ts";
import { assert } from "../../../test/support/index.ts";
import { recordingParent } from "../../../test/support/parent-messages.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

function report(content: string) {
	return { customType: "subagent_result", content, display: true };
}

function usage(note: string) {
	const tokens = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
	const cost = { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 };

	return { kind: "subagent", provider: "anthropic", model: "m1", usage: { ...tokens, cost }, note };
}

function usageRecordingParent() {
	const notes: Array<string | undefined> = [];
	const parent = recordingParent();

	return {
		...parent,
		notes,
		pi: { ...parent.pi, appendUsage: (record: { note?: string }) => notes.push(record.note) },
	};
}

void describe("parent delivery across a reload", () => {
	afterEach(() => {
		resetRuntimeSlots("parentDelivery");
	});

	void it("sends through the launching runtime while no reload replaced it", () => {
		const launching = recordingParent();

		parentMessageSink(launching.pi).sendMessage(report("done"), { triggerTurn: true, deliverAs: "steer" });

		assert.deepEqual(
			launching.sent.map(({ content, options }) => [content, options]),
			[["done", { triggerTurn: true, deliverAs: "steer" }]],
		);
	});

	void it("holds reports during a reload and hands them, in order, to the runtime that starts next", () => {
		const launching = recordingParent();
		const sink = parentMessageSink(launching.pi);

		suspendParentDelivery(launching.pi);
		sink.sendMessage(report("first"), { triggerTurn: true, deliverAs: "steer" });
		sink.sendMessage(report("second"));
		assert.deepEqual(launching.sent, [], "nothing reaches the runtime that is being replaced");

		const reloaded = recordingParent();

		resumeParentDelivery(reloaded.pi);
		assert.deepEqual(
			reloaded.sent.map(({ content, options }) => [content, options]),
			[
				["first", { triggerTurn: true, deliverAs: "steer" }],
				["second", undefined],
			],
		);

		sink.sendMessage(report("later"));
		assert.deepEqual(
			reloaded.sent.map(({ content }) => content),
			["first", "second", "later"],
			"a later report goes straight to the reloaded runtime",
		);
		assert.deepEqual(launching.sent, []);
	});

	void it("follows a chain of reloads to the newest runtime", () => {
		const launching = recordingParent();
		const sink = parentMessageSink(launching.pi);
		const second = recordingParent();
		const third = recordingParent();

		suspendParentDelivery(launching.pi);
		resumeParentDelivery(second.pi);
		suspendParentDelivery(second.pi);
		resumeParentDelivery(third.pi);
		sink.sendMessage(report("done"));

		assert.deepEqual(
			third.sent.map(({ content }) => content),
			["done"],
		);
		assert.deepEqual([...launching.sent, ...second.sent], []);
	});

	void it("lets a runtime that starts again with the same pi take its held reports back", () => {
		const launching = recordingParent();
		const sink = parentMessageSink(launching.pi);

		suspendParentDelivery(launching.pi);
		sink.sendMessage(report("held"));
		resumeParentDelivery(launching.pi);
		sink.sendMessage(report("after"));

		assert.deepEqual(
			launching.sent.map(({ content }) => content),
			["held", "after"],
		);
	});

	void it("holds usage records during a reload and hands them to the runtime that starts next", () => {
		const launching = usageRecordingParent();
		const sink = parentMessageSink(launching.pi);

		sink.appendUsage(usage("before"));
		suspendParentDelivery(launching.pi);
		sink.appendUsage(usage("held"));
		assert.deepEqual(launching.notes, ["before"], "nothing reaches the runtime that is being replaced");

		const reloaded = usageRecordingParent();

		resumeParentDelivery(reloaded.pi);
		sink.appendUsage(usage("later"));
		assert.deepEqual(reloaded.notes, ["held", "later"]);
		assert.deepEqual(launching.notes, ["before"]);
	});

	void it("records no usage on a runtime without appendUsage (Pi before 1.8.0) and still delivers its reports", () => {
		const launching = recordingParent();
		const sink = parentMessageSink(launching.pi);

		suspendParentDelivery(launching.pi);
		sink.appendUsage(usage("held"));
		sink.sendMessage(report("done"));
		resumeParentDelivery(launching.pi);
		sink.appendUsage(usage("after"));

		assert.deepEqual(
			launching.sent.map(({ content }) => content),
			["done"],
		);
	});

	void it("leaves runtimes that were never reloaded alone when another session starts", () => {
		const first = recordingParent();
		const other = recordingParent();

		resumeParentDelivery(other.pi);
		parentMessageSink(first.pi).sendMessage(report("done"));

		assert.deepEqual(
			first.sent.map(({ content }) => content),
			["done"],
		);
		assert.deepEqual(other.sent, []);
	});
});
