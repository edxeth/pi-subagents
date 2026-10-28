import { join } from "node:path";
import { describe, it } from "node:test";
import {
	clearAnswerWaitSidecar,
	readAnswerWaitSidecar,
	writeAnswerWaitSidecar,
} from "../../src/session/answer-wait-sidecar.ts";
import { assert, createTestDir, writeFileSync } from "../support/index.ts";

const WAIT = { questionId: "m-1a2b3c4d", deadlineAt: 1_700_000_600_000, runStartedAt: 1_700_000_000_000 };

function sessionIn(dir: string): string {
	return join(dir, "child.jsonl");
}

void describe("answer wait sidecar", () => {
	void it("reads back the wait the child declared", () => {
		const sessionFile = sessionIn(createTestDir());

		writeAnswerWaitSidecar(sessionFile, WAIT);
		assert.deepEqual(readAnswerWaitSidecar(sessionFile), WAIT);
	});

	void it("reads no wait while the child declared none, and after it withdrew the declaration", () => {
		const sessionFile = sessionIn(createTestDir());

		assert.equal(readAnswerWaitSidecar(sessionFile), undefined);
		writeAnswerWaitSidecar(sessionFile, WAIT);
		clearAnswerWaitSidecar(sessionFile);
		assert.equal(readAnswerWaitSidecar(sessionFile), undefined);
		assert.doesNotThrow(() => clearAnswerWaitSidecar(sessionFile), "withdrawing twice is harmless");
	});

	void it("rejects a record that is not a declared wait instead of crediting it", () => {
		const sessionFile = sessionIn(createTestDir());

		writeFileSync(`${sessionFile}.wait`, "not json");
		assert.throws(() => readAnswerWaitSidecar(sessionFile), /child\.jsonl\.wait/);

		writeFileSync(`${sessionFile}.wait`, JSON.stringify({ questionId: "m-1a2b3c4d", deadlineAt: "soon" }));
		assert.throws(() => readAnswerWaitSidecar(sessionFile), /deadlineAt/);
	});
});
