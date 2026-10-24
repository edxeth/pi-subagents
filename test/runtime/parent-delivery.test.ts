import { afterEach, describe, it } from "node:test";
import {
	parentMessageSink,
	resetParentDeliveryForTest,
	resumeParentDelivery,
	suspendParentDelivery,
} from "../../src/runtime/parent-delivery.ts";
import { assert } from "../support/index.ts";
import { recordingParent } from "./parent-messages.ts";

/**
 * Plan decision 6: a parent `/reload` keeps its children, so a child's report
 * still reaches the parent. Pi's reload makes the old runtime's `pi` throw on
 * use, so the report goes to the runtime that replaced it, also when the child
 * finishes between the reload's `session_shutdown` and its `session_start`.
 */

function report(content: string) {
	return { customType: "subagent_result", content, display: true };
}

void describe("parent delivery across a reload", () => {
	afterEach(() => {
		resetParentDeliveryForTest();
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
