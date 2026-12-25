import { recoverResultDetails } from "../outcome-report.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

void describe("recoverResultDetails", () => {
	void it("reads the full details payload", () => {
		const details = recoverResultDetails({
			type: "custom_message",
			customType: "subagent_result",
			details: {
				id: "run-1",
				name: "auth-scout",
				agent: "scout",
				status: "failed",
				exitCode: 2,
				elapsed: 8,
				sessionFile: "/tmp/auth-scout.jsonl",
				errorMessage: "boom",
			},
		});

		assert.deepEqual(details, {
			id: "run-1",
			name: "auth-scout",
			agent: "scout",
			status: "failed",
			exitCode: 2,
			elapsed: 8,
			sessionFile: "/tmp/auth-scout.jsonl",
			errorMessage: "boom",
		});
	});

	void it("falls back to the exit code when the status is not a known one", () => {
		const completed = recoverResultDetails({
			type: "custom_message",
			customType: "subagent_result",
			details: { name: "scout", status: "weird", exitCode: 0 },
		});

		const failed = recoverResultDetails({
			type: "custom_message",
			customType: "subagent_result",
			details: { name: "scout", status: "weird", exitCode: 3 },
		});

		assert.equal(completed?.status, "completed");
		assert.equal(failed?.status, "failed");
		assert.equal(failed?.id, "scout");
	});

	void it("rejects other entry types and entries without a usable name", () => {
		assert.equal(recoverResultDetails({ type: "message", customType: "subagent_result" }), undefined);
		assert.equal(recoverResultDetails({ type: "custom_message", customType: "other" }), undefined);
		assert.equal(recoverResultDetails({ type: "custom_message", customType: "subagent_result" }), undefined);
		assert.equal(
			recoverResultDetails({ type: "custom_message", customType: "subagent_result", details: { status: "failed" } }),
			undefined,
		);
	});
});
