import { readSessionSteps, type SessionStepsRead } from "../../src/session/session-steps.ts";
import type { ChildStateSnapshot } from "../../src/session/child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";
import {
	codemodeNestedSession,
	longStreamingReplySession,
	ObservationSession,
	parallelToolsSession,
	sequentialToolsSession,
	textBlock,
	thinkingBlock,
	toolCallBlock,
} from "../support/observation-sessions.ts";

function stepsOf(
	session: ObservationSession,
	state?: Partial<ChildStateSnapshot>,
	options: { truncateLast?: boolean } = {},
) {
	const sessionFile = join(createTestDir(), "child.jsonl");
	session.write(sessionFile, options);

	return readSessionSteps(sessionFile, {
		branchMove: state?.branchMove,
		runningToolIds: new Set((state?.runningTools ?? []).map((tool) => tool.id)),
	});
}

function okRecords(read: SessionStepsRead): { records: string[]; notes: string[] } {
	assert.equal(read.kind, "ok");

	if (read.kind !== "ok") throw new Error("unreachable");

	return read;
}

void describe("steps along the child's active branch", () => {
	void it("labels sequential calls as done, running, and still queued", () => {
		const { session, state } = sequentialToolsSession();
		const { records } = okRecords(stepsOf(session, state));

		assert.deepEqual(records, [
			'12:00:00 user: "Run the checks one by one."',
			'12:00:01 tool bash {"command":"npm run lint"} → ok, 7 B',
			'12:00:01 tool bash {"command":"npm run typecheck"} → running',
			'12:00:01 tool bash {"command":"npm test"} → no result yet',
		]);
	});

	void it("labels parallel calls that run at once as running", () => {
		const { session, state } = parallelToolsSession();
		const { records } = okRecords(stepsOf(session, state));

		assert.deepEqual(records.slice(1), [
			'12:00:01 tool read {"path":"src/a.ts"} → running',
			'12:00:01 tool read {"path":"src/b.ts"} → running',
		]);
	});

	void it("shows the last finished step during a long streaming reply, with the result size", () => {
		const { session, state } = longStreamingReplySession();
		const { records } = okRecords(stepsOf(session, state));

		assert.deepEqual(records.slice(1), [
			'12:00:01 assistant: "Reading the notes first." (24 chars)',
			'12:00:01 tool read {"path":"notes.md"} → ok, 2.9 KB',
		]);
	});

	void it("shows a running codemode script as one running call", () => {
		const { session, state } = codemodeNestedSession();
		const { records } = okRecords(stepsOf(session, state));

		assert.equal(
			records.at(-1),
			`12:00:01 tool codemode {"code":"await tools.bash({ command: 'git log' })"} → running`,
		);
	});

	void it("drops thinking blocks and system messages, and previews a failed call's error", () => {
		const session = new ObservationSession();
		session.system();
		session.user("Edit the file.");
		session.assistant([
			thinkingBlock("PRIVATE REASONING"),
			textBlock("Editing."),
			toolCallBlock("call-e", "edit", { path: "a.ts" }),
		]);
		session.toolResult("call-e", "edit", "oldText not found in a.ts", true);
		session.assistant([], { stopReason: "error", errorMessage: "provider overloaded" });
		const { records } = okRecords(stepsOf(session));
		const text = records.join("\n");

		assert.ok(!text.includes("PRIVATE REASONING"), "thinking never appears");
		assert.ok(!text.includes("SYSTEM PROMPT TEXT"), "system material is removed");
		assert.deepEqual(records.slice(1), [
			'12:00:02 assistant: "Editing." (8 chars)',
			'12:00:02 tool edit {"path":"a.ts"} → error, 25 B: "oldText not found in a.ts"',
			'12:00:04 assistant error: "provider overloaded"',
		]);
	});

	void it("keeps the steps before a compaction and records the compaction", () => {
		const session = new ObservationSession();
		const first = session.user("Start.");
		session.assistant([textBlock("Step one.")]);
		session.compaction(first, 120_000);
		session.user("Continue.");
		const { records } = okRecords(stepsOf(session));

		assert.deepEqual(records, [
			'12:00:00 user: "Start."',
			'12:00:01 assistant: "Step one." (9 chars)',
			"12:00:02 compaction: earlier context summarized (120000 tokens before)",
			'12:00:03 user: "Continue."',
		]);
	});

	void it("marks a step a context edit removed from or replaced in the model's context", () => {
		const session = new ObservationSession();
		session.user("Read it.");
		session.assistant([toolCallBlock("call-1", "read", { path: "big.log" })]);
		const result = session.toolResult("call-1", "read", "huge output");
		const reply = session.assistant([textBlock("Done reading.")]);
		session.contextEdit(result, null);
		session.contextEdit(reply, "shortened");
		const { records } = okRecords(stepsOf(session));

		assert.deepEqual(records.slice(1), [
			'12:00:01 tool read {"path":"big.log"} → ok, 11 B [omitted from context]',
			'12:00:03 assistant: "Done reading." (13 chars) [replaced in context]',
		]);
	});

	void it("follows an operator branch move the session file does not show yet, until a newer entry exists", () => {
		const session = new ObservationSession();
		session.user("Try plan A.");
		const fork = session.assistant([textBlock("Plan A failed.")]);
		session.user("Abandoned branch.");
		session.assistant([textBlock("Abandoned reply.")]);
		const movedAt = session.clock;
		const moved = { leafId: fork, at: movedAt };

		assert.deepEqual(okRecords(stepsOf(session, { branchMove: moved })).records, [
			'12:00:00 user: "Try plan A."',
			'12:00:01 assistant: "Plan A failed." (14 chars)',
		]);

		session.moveLeaf(fork);
		session.append({
			type: "message",
			message: { role: "user", content: [textBlock("Try plan B.")], timestamp: movedAt + 1000 },
		});

		// Pi writes the new entry one second after the move: it is the leaf now.
		session.entries[session.entries.length - 1].timestamp = new Date(movedAt + 1000).toISOString();
		assert.deepEqual(okRecords(stepsOf(session, { branchMove: moved })).records.slice(2), [
			'12:00:05 user: "Try plan B."',
		]);
	});

	void it("skips a last line that is still being written and says so", () => {
		const { session, state } = sequentialToolsSession();
		const read = okRecords(stepsOf(session, state, { truncateLast: true }));

		assert.equal(read.records.length, 4, "the half-written tool result is not read");
		assert.ok(read.records[2].endsWith("→ running"));
		assert.deepEqual(read.notes, ["the last line is still being written; it was skipped"]);
	});

	void it("reports a missing transcript", () => {
		assert.deepEqual(readSessionSteps(join(createTestDir(), "none.jsonl"), { runningToolIds: new Set() }), {
			kind: "missing",
		});
	});
});
