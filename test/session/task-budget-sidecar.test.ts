import { writeFileSync } from "node:fs";
import { readTaskBudgetSidecar, writeTaskBudgetSidecar } from "../../src/session/task-budget-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";

function sessionFile(): string {
	return join(createTestDir(), "observer.jsonl");
}

void describe("task budget file format", () => {
	void it("reads back the task identity and the spent bytes the writer wrote, beside the session file", () => {
		const file = sessionFile();

		writeTaskBudgetSidecar(file, { taskId: "task-7", observationBytes: 1234, attentionAlerts: 3 });

		assert.deepEqual(readTaskBudgetSidecar(file), {
			kind: "ok",
			budget: { taskId: "task-7", observationBytes: 1234, attentionAlerts: 3 },
		});
		assert.deepEqual(readTaskBudgetSidecar(`${file}.other`), { kind: "missing" }, "the file belongs to one session");
	});

	// ADR 0006, "Flow control": messages count nothing per task; a file from a runtime that counted them still reads.
	void it("reads a file written while message budgets existed, ignoring its message spend, and one written before alerts existed", () => {
		const file = sessionFile();
		writeFileSync(
			`${file}.task-budget`,
			'{"version":1,"taskId":"t","observationBytes":5,"messages":{"bytes":3,"wakes":"spent","accepted":[{"sender":"s"}],"noticed":[3]}}',
		);

		assert.deepEqual(readTaskBudgetSidecar(file), {
			kind: "ok",
			budget: { taskId: "t", observationBytes: 5, attentionAlerts: 0 },
		});
	});

	void it("reads a file without a messages field", () => {
		const file = sessionFile();
		writeFileSync(`${file}.task-budget`, '{"version":1,"taskId":"t","observationBytes":7,"attentionAlerts":2}');

		assert.deepEqual(readTaskBudgetSidecar(file), {
			kind: "ok",
			budget: { taskId: "t", observationBytes: 7, attentionAlerts: 2 },
		});
	});

	void it("reports a missing file as missing", () => {
		assert.deepEqual(readTaskBudgetSidecar(sessionFile()), { kind: "missing" });
	});

	void it("reports a file it cannot use as unreadable, naming why", () => {
		const cases: Array<[string, RegExp]> = [
			["{", /^not JSON/],
			["[]", /^not a JSON object$/],
			['{"version":2,"taskId":"t","observationBytes":0}', /^unsupported version 2$/],
			['{"version":1,"observationBytes":0}', /^field taskId is missing or not a string$/],
			['{"version":1,"taskId":"t","observationBytes":"9"}', /^field observationBytes is missing or not a byte count$/],
			['{"version":1,"taskId":"t","observationBytes":-1}', /^field observationBytes is missing or not a byte count$/],
			[
				'{"version":1,"taskId":"t","observationBytes":0,"attentionAlerts":"2"}',
				/^field attentionAlerts is not an alert count$/,
			],
			[
				'{"version":1,"taskId":"t","observationBytes":0,"attentionAlerts":-1}',
				/^field attentionAlerts is not an alert count$/,
			],
		];

		for (const [text, reason] of cases) {
			const file = sessionFile();
			writeFileSync(`${file}.task-budget`, text);
			const read = readTaskBudgetSidecar(file);

			assert.equal(read.kind, "unreadable", text);

			if (read.kind === "unreadable") assert.match(read.reason, reason, text);
		}
	});
});
