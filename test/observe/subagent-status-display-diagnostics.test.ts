import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { chargeObservationBytes, OBSERVATION_RUN_BYTES } from "../../src/observe/observation-ledger.ts";
import { writeChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import type { StatusParams } from "../../src/observe/subagent-status-request.ts";
import { registerSubagentStatusTool } from "../../src/observe/subagent-status-tool.ts";
import type { StatusDisplay } from "../../src/observe/subagent-status-display.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import {
	childStateFixture,
	OBSERVATION_T0,
	ObservationSession,
	toolCallBlock,
} from "../support/observation-sessions.ts";

function scout() {
	const sessionFile = join(createTestDir(), "auth-scout.jsonl");

	setRunningSubagentForTest({
		id: "a1b2",
		name: "auth-scout",
		task: "Task",
		agent: "scout",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: OBSERVATION_T0 - 60_000,
		sessionFile,
	});

	return sessionFile;
}

function registered() {
	const recorder = new ExtensionRecorder();
	const ctx: ExtensionContext = extensionContext();
	registerSubagentStatusTool(recorder.api, () => true, {});
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "input", text: "next task", source: "interactive" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);

	return recorder;
}

async function call(recorder: ExtensionRecorder, params: StatusParams) {
	const tool = recorder.tools.get("subagent_status");

	if (!tool) throw new Error("subagent_status was not registered");
	const result = await tool.execute("call-status", params, undefined, undefined, toolContext({ hasUI: false }));
	const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	const display: StatusDisplay = JSON.parse(JSON.stringify(result.details)).display;

	return { text, display };
}

void describe("user view keeps what the agent's view says (review F4, F5)", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("shows the roster to the user once the observation cap is spent (F5)", async () => {
		const recorder = registered();
		const file = scout();
		new ObservationSession().write(file);
		writeChildStateSidecar(file, childStateFixture());
		chargeObservationBytes(OBSERVATION_RUN_BYTES);

		const { text, display } = await call(recorder, {});

		assert.match(text, /cap spent/);
		assert.equal(display.kind, "roster");
		assert.deepEqual(display.kind === "roster" ? display.rows.map((row) => row.name) : [], ["auth-scout"]);
		assert.match(display.kind === "roster" ? (display.notes ?? []).join("\n") : "", /cap spent/);
	});

	void it("states the size the refused view needed, not the size of the refusal (F5)", async () => {
		const recorder = registered();
		scout();
		chargeObservationBytes(OBSERVATION_RUN_BYTES - 4096);

		const { text, display } = await call(recorder, { who: "x".repeat(8000) });
		const needed = /needs (\d+) KB/.exec(text)?.[1];

		assert.equal(needed, "5");
		assert.match(display.kind === "note" ? display.text : "", /needs 5 KB/);
	});

	void it("keeps the session notes and the next-page call of an opened step (F4)", async () => {
		const recorder = registered();
		const file = scout();
		const session = new ObservationSession();
		session.assistant([toolCallBlock("c", "bash", { command: "seq 20000" })]);
		session.toolResult("c", "bash", Array.from({ length: 20_000 }, (_, n) => String(n)).join("\n"));
		session.user("still being written");
		session.write(file, { truncateLast: true });
		writeChildStateSidecar(file, childStateFixture());

		const { text, display } = await call(recorder, { who: "auth-scout", open: "1" });
		const more = /^More: .*$/m.exec(text)?.[0];

		assert.ok(more, text.slice(-400));
		assert.equal(display.kind, "open");

		if (display.kind !== "open") return;
		assert.equal(display.more, more);
		assert.ok(
			display.notes?.some((note) => note.includes("still being written")),
			JSON.stringify(display.notes),
		);
	});
});
