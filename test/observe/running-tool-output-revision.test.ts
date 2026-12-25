import type {
	SessionStartEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import { statusFingerprint } from "../../src/observe/child-observation.ts";
import type { ObservedChild } from "../../src/observe/child-state-health.ts";
import { flushChildState, installChildStateRecorder } from "../../src/child-state/child-state-recorder.ts";
import { RECORDED_SESSION_WORK } from "../../src/jobs/recorded-session-work.ts";
import { readChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join, writeFileSync } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

const T0 = 1_800_000_000_000;

function update(text: string) {
	return {
		type: "tool_execution_update",
		toolCallId: "call-1",
		toolName: "bash",
		args: { command: "npm test" },
		partialResult: { content: [{ type: "text", text }], details: undefined },
	} satisfies ToolExecutionUpdateEvent;
}

void describe("a running tool's output counts as changed by revision, not by clock", () => {
	void it("sees new output of a running call as a change, also within the same millisecond", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const sessionFile = join(createTestDir(), "child.jsonl");
		writeFileSync(sessionFile, "");
		const recorder = new ExtensionRecorder();
		installChildStateRecorder(recorder.api, RECORDED_SESSION_WORK, { PI_SUBAGENT_SESSION: sessionFile });
		const ctx = extensionContext();

		const child: ObservedChild = {
			id: "a1",
			name: "worker",
			agent: undefined,
			mode: "background",
			startTime: T0 - 1000,
			sessionFile,
		};

		const probe = { isProcessAlive: () => true };

		recorder.emit({ type: "session_start", reason: "startup" } satisfies SessionStartEvent, ctx);
		recorder.emit(
			{
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "bash",
				args: { command: "npm test" },
			} satisfies ToolExecutionStartEvent,
			ctx,
		);
		recorder.emit(update("ok 1"), ctx);
		flushChildState(recorder.api);
		const before = statusFingerprint(child, readChildStateSidecar(sessionFile), probe);

		recorder.emit(update("ok 1\nok 2"), ctx);
		flushChildState(recorder.api);
		const after = statusFingerprint(child, readChildStateSidecar(sessionFile), probe);

		assert.notEqual(after, before);
	});
});
