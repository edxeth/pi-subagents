import type { JsonObject } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { recordedChildren } from "../../src/session/child-launch-records.ts";
import { assert, describe, it } from "../support/index.ts";

/** A tool result as Pi records it; `details` is what the launching tool returned. */
function toolResult(sessionManager: SessionManager, toolName: string, details: JsonObject): void {
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: `call-${sessionManager.getEntries().length}`,
		toolName,
		content: [{ type: "text", text: "done" }],
		details,
		isError: false,
		timestamp: 0,
	});
}

void describe("children a session's transcript records (ADR 0006, Trust boundary)", () => {
	void it("reads single launches, batches and resumes, and skips no-session children and other tools", () => {
		const session = SessionManager.inMemory("/repo");
		session.appendMessage({ role: "user", content: "go", timestamp: 0 });
		// getStartedSubagentDetails (src/runtime/running-registry.ts)
		toolResult(session, "subagent", { id: "a1", name: "scout", sessionFile: "/s/a1.jsonl", status: "started" });
		// The batch result (src/tools/subagent-batch-launch.ts): one details entry per child.
		toolResult(session, "subagent", {
			status: "started",
			children: [
				{ id: "b1", name: "fixer", sessionFile: "/s/b1.jsonl" },
				{ id: "b2", name: "nosession", noSession: true },
			],
		});
		// subagent_resume (src/tools/resume-tool.ts)
		toolResult(session, "subagent_resume", { id: "a1", name: "scout", sessionFile: "/s/a1.jsonl", status: "started" });
		toolResult(session, "bash", { id: "x", name: "fake", sessionFile: "/s/x.jsonl" });

		assert.deepEqual(recordedChildren(session.getEntries()), [
			{ id: "a1", name: "scout", sessionFile: "/s/a1.jsonl" },
			{ id: "b1", name: "fixer", sessionFile: "/s/b1.jsonl" },
			{ id: "a1", name: "scout", sessionFile: "/s/a1.jsonl" },
		]);
	});
});
