import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveChildTarget } from "../../src/runtime/message-targets.ts";
import type { CompletedSubagentResult, RunningSubagent } from "../../src/types.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

function running(id: string, name: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
		id,
		name,
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: 0,
		sessionFile: join(createTestDir(), `${id}.jsonl`),
		...overrides,
	};
}

function completed(
	id: string,
	name: string,
	sessionFile?: string,
	overrides: Partial<CompletedSubagentResult> = {},
): CompletedSubagentResult {
	return {
		id,
		name,
		task: "t",
		summary: "done",
		sessionFile,
		exitCode: 0,
		elapsed: 1,
		mode: "background",
		status: "completed",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		deliveredTo: null,
		...overrides,
	};
}

function verifierRefusal(name: string, id: string) {
	return {
		refusal: `Refused: ${name} (${id}) is part of an llm-as-a-verifier run; its attempts stay independent and take no messages.`,
	};
}

void describe("resolving the child a parent messages", () => {
	void it("finds a running child by id, by unique name, and by name in another case", () => {
		const scout = running("a1", "scout");
		const children = [scout, running("b2", "Worker")];

		assert.equal(resolveChildTarget("a1", children, []).child, scout);
		assert.equal(resolveChildTarget(" scout ", children, []).child, scout);
		assert.equal(resolveChildTarget("worker", children, []).child?.id, "b2");
	});

	void it("refuses an ambiguous name and lists the candidates with their ids", () => {
		const children = [running("a1", "scout"), running("b2", "scout")];

		assert.deepEqual(resolveChildTarget("scout", children, []), {
			refusal: 'Refused: "scout" names 2 running children; use an id: scout (a1), scout (b2).',
		});
	});

	void it("refuses an exited child with guidance to resume it", () => {
		assert.deepEqual(resolveChildTarget("scout", [], [completed("a1", "scout", "/s/a1.jsonl")]), {
			refusal:
				"Refused: scout (a1) has ended, so no message reaches it. Use subagent_resume with sessionFile /s/a1.jsonl and put the message in its task.",
		});
	});

	// ADR 0006, "Session without a file": a no-session child keeps no session file, so nothing can resume it.
	void it("refuses an exited no-session child and says it cannot be resumed", () => {
		assert.deepEqual(resolveChildTarget("scout", [], [completed("a1", "scout", undefined, { noSession: true })]), {
			refusal:
				"Refused: scout (a1) has ended, so no message reaches it. It ran with no-session and kept no session file, so it cannot be resumed; launch a new subagent and put the message in its task.",
		});
	});

	void it("refuses an unknown address with a bounded list of running children", () => {
		const children = Array.from({ length: 22 }, (_, index) => running(`id${index}`, `w${index}`));
		const result = resolveChildTarget("parent", children, []);

		assert.match(
			result.refusal ?? "",
			/^Refused: "parent" is not one of your running children\. You can reach: w0 \(id0\), /,
		);
		assert.match(result.refusal ?? "", /w19 \(id19\), and 2 more\.$/);
		assert.deepEqual(resolveChildTarget("x", [], []), {
			refusal: 'Refused: "x" is not one of your running children, and you have no running children.',
		});
	});

	void it("refuses an llm-as-a-verifier run or attempt", () => {
		const attempt = running("v1", "attempt-1");
		writeFileSync(`${attempt.sessionFile}.vf-attempt`, "{}");
		const fanOut = running("v2", "verify", { verifiedRunDir: "/runs/r1" });

		assert.deepEqual(resolveChildTarget("v1", [attempt], []), verifierRefusal("attempt-1", "v1"));
		assert.deepEqual(resolveChildTarget("v2", [fanOut], []), verifierRefusal("verify", "v2"));
	});
});
