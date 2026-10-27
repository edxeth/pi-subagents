import { writeFileSync } from "node:fs";
import { readTaskBudgetSidecar, writeTaskBudgetSidecar } from "../../src/session/task-budget-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";

function sessionFile(): string {
	return join(createTestDir(), "observer.jsonl");
}

void describe("task budget file format", () => {
	void it("reads back the task identity and the spent bytes the writer wrote, beside the session file", () => {
		const file = sessionFile();

		const messages = {
			bytes: 900,
			wakes: 1,
			accepted: [{ sender: "/s/root.jsonl.inbox", fingerprint: "ab12", sentAt: 5 }],
			sideways: 1,
		};

		writeTaskBudgetSidecar(file, { taskId: "task-7", observationBytes: 1234, messages, attentionAlerts: 3 });

		assert.deepEqual(readTaskBudgetSidecar(file), {
			kind: "ok",
			budget: { taskId: "task-7", observationBytes: 1234, messages, attentionAlerts: 3 },
		});
		assert.deepEqual(readTaskBudgetSidecar(`${file}.other`), { kind: "missing" }, "the file belongs to one session");
	});

	// Ticket 12: the sender's sideways count joined the message spend.
	void it("reads a file written before alerts existed as a task with no alerts and no sideways letters sent", () => {
		const file = sessionFile();
		writeFileSync(
			`${file}.task-budget`,
			'{"version":1,"taskId":"t","observationBytes":5,"messages":{"bytes":3,"wakes":1,"accepted":[]}}',
		);

		assert.deepEqual(readTaskBudgetSidecar(file), {
			kind: "ok",
			budget: {
				taskId: "t",
				observationBytes: 5,
				messages: { bytes: 3, wakes: 1, accepted: [], sideways: 0 },
				attentionAlerts: 0,
			},
		});
	});

	void it("reads a file written before message budgets existed as a task that spent no message budget", () => {
		const file = sessionFile();
		writeFileSync(`${file}.task-budget`, '{"version":1,"taskId":"t","observationBytes":7,"attentionAlerts":2}');

		assert.deepEqual(readTaskBudgetSidecar(file), {
			kind: "ok",
			budget: {
				taskId: "t",
				observationBytes: 7,
				messages: { bytes: 0, wakes: 0, accepted: [], sideways: 0 },
				attentionAlerts: 2,
			},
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
			['{"version":1,"taskId":"t","observationBytes":0,"messages":[]}', /^field messages is not an object$/],
			[
				'{"version":1,"taskId":"t","observationBytes":0,"messages":{"bytes":-1,"wakes":0,"accepted":[]}}',
				/^field messages has no byte or wake count$/,
			],
			[
				'{"version":1,"taskId":"t","observationBytes":0,"messages":{"bytes":0,"wakes":0.5,"accepted":[]}}',
				/^field messages has no byte or wake count$/,
			],
			[
				'{"version":1,"taskId":"t","observationBytes":0,"messages":{"bytes":0,"wakes":0}}',
				/^field messages has no accepted list$/,
			],
			[
				'{"version":1,"taskId":"t","observationBytes":0,"messages":{"bytes":0,"wakes":0,"accepted":[],"sideways":-1}}',
				/^field messages has a sideways count that is not a count$/,
			],
			[
				'{"version":1,"taskId":"t","observationBytes":0,"messages":{"bytes":0,"wakes":0,"accepted":[{"sender":"s","sentAt":1}]}}',
				/^field messages has an accepted entry without sender, fingerprint and sentAt$/,
			],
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
