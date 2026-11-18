import { mkdirSync, writeFileSync } from "node:fs";
import { readChildStateSidecar, writeChildStateSidecar } from "../child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { childStateFixture } from "../../../test/support/observation-sessions.ts";

function sessionFile(): string {
	return join(createTestDir(), "child.jsonl");
}

void describe("child state file format", () => {
	void it("reads back what the writer wrote, with the raw text kept for change detection", () => {
		const file = sessionFile();

		const state = childStateFixture({
			runningTools: [{ id: "c/1", name: "bash", args: "{}", startedAt: 5, parentId: "c" }],
			recentToolCalls: [{ name: "read", args: "{}", isError: false, endedAt: 4, durationMs: 9, nested: true }],
			lastError: { source: "model", message: "boom", at: 3 },
			callStreak: { kind: "same-failure", name: "flaky_probe", args: "{}", count: 4 },
			context: { tokens: null, window: 1000, percent: null },
			thinkingLevel: "high",
			branchMove: { leafId: null, at: 2 },
		});

		writeChildStateSidecar(file, state);
		const read = readChildStateSidecar(file);

		assert.equal(read.kind, "ok");

		if (read.kind !== "ok") return;
		assert.deepEqual(read.state, state);
		assert.match(read.raw, /"version":1/);
	});

	void it("reports a missing file as missing", () => {
		assert.deepEqual(readChildStateSidecar(sessionFile()), { kind: "missing" });
	});

	void it("reports a file it cannot use as unreadable, naming why", () => {
		const cases: Array<[string, string]> = [
			["{", "not JSON"],
			["[]", "not a JSON object"],
			[JSON.stringify({ ...childStateFixture(), version: 2 }), "unsupported version 2"],
			[JSON.stringify({ ...childStateFixture(), version: 1, state: "dancing" }), 'unknown state "dancing"'],
			[JSON.stringify({ ...childStateFixture(), version: 1, turns: "3" }), "field turns is missing or not a number"],
			[
				JSON.stringify({ ...childStateFixture(), version: 1, runningTools: [{ id: 1 }] }),
				"field runningTools is missing or malformed",
			],
		];

		for (const [text, reason] of cases) {
			const file = sessionFile();
			writeFileSync(`${file}.state`, text);
			const read = readChildStateSidecar(file);

			assert.equal(read.kind, "unreadable", text);

			if (read.kind === "unreadable") assert.ok(read.reason.startsWith(reason), `${read.reason} starts with ${reason}`);
		}
	});

	void it("reports a state path it cannot read as unreadable", () => {
		const file = sessionFile();
		mkdirSync(`${file}.state`);

		assert.equal(readChildStateSidecar(file).kind, "unreadable");
	});
});
