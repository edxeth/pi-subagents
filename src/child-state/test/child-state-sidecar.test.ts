import { mkdirSync, writeFileSync } from "node:fs";
import { readChildStateSidecar, writeChildStateSidecar } from "../child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { childStateFixture } from "../../../test/support/observation-sessions.ts";

function sessionFile() {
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
			interrupt: { letterId: "m-0000a1b2", at: 6, stopped: [{ name: "bash", args: "{}", ranMs: 7 }], resumedAt: 8 },
		});

		writeChildStateSidecar(file, state);
		const read = readChildStateSidecar(file);

		assert.equal(read.kind, "ok");

		if (read.kind !== "ok") return;
		assert.deepEqual(read.state, state);
		assert.match(read.raw, /"version":1/);
	});

	void it("reads back a job's title, and a job without one as before", () => {
		const file = sessionFile();
		const base = { command: "npm test", state: "running" as const, startedAt: 1, logPath: "/x.log" };

		const state = childStateFixture({
			jobs: [
				{ id: "j-0001", title: "Unit tests", ...base },
				{ id: "j-0002", ...base },
			],
		});

		writeChildStateSidecar(file, state);
		const read = readChildStateSidecar(file);

		assert.equal(read.kind, "ok");

		if (read.kind !== "ok") return;
		assert.deepEqual(read.state.jobs, state.jobs);
		assert.equal(Object.hasOwn(read.state.jobs?.[1] ?? {}, "title"), false);
	});

	void it("drops a state file's title that a start would refuse, or a blank one, when it reads it, and keeps the job", () => {
		const file = sessionFile();
		const base = { command: "npm test", state: "running" as const, startedAt: 1, logPath: "/x.log" };

		const refused = [
			"",
			"   ",
			"Unit\ntests",
			"Unit \u202Etests",
			"Unit\u2028tests",
			"Unit \ud800",
			"x".repeat(81),
			"---",
		];

		const state = childStateFixture({
			jobs: [
				...refused.map((title, index) => ({ id: `j-000${index}`, title, ...base })),
				{ id: "j-0009", title: " Unit tests ", ...base },
			],
		});

		writeChildStateSidecar(file, state);
		const read = readChildStateSidecar(file);

		assert.equal(read.kind, "ok");

		if (read.kind !== "ok") return;
		assert.deepEqual(
			read.state.jobs?.map((job) => [job.id, job.title]),
			[...refused.map((_, index) => [`j-000${index}`, undefined]), ["j-0009", "Unit tests"]],
		);
	});

	void it("reads back a running call's output tail and an interrupt acknowledgement", () => {
		const file = sessionFile();

		const state = childStateFixture({
			runningTools: [
				{ id: "c", name: "bash", args: '{"command":"npm test"}', startedAt: 5, output: "ok 1\n", outputAt: 7 },
			],
			interrupt: {
				letterId: "letter-1",
				at: 9,
				stopped: [{ name: "bash", args: '{"command":"npm test"}', ranMs: 4000 }],
				resumedAt: 10,
			},
		});

		writeChildStateSidecar(file, state);
		const read = readChildStateSidecar(file);

		assert.equal(read.kind, "ok");

		if (read.kind === "ok") assert.deepEqual(read.state, state);
	});

	void it("drops a malformed interrupt field and keeps the rest of the state", () => {
		const file = sessionFile();
		const interrupt = { letterId: "letter-1", at: 9, stopped: [{ name: "bash", args: 3, ranMs: 1 }] };
		writeFileSync(`${file}.state`, JSON.stringify({ ...childStateFixture({ turns: 4 }), version: 1, interrupt }));
		const read = readChildStateSidecar(file);

		assert.equal(read.kind, "ok");

		if (read.kind === "ok") {
			assert.equal(read.state.interrupt, undefined);
			assert.equal(read.state.turns, 4);
		}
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
