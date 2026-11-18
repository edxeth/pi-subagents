import type { JsonObject } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { recordedChildren } from "../child-launch-records.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

function toolResult(sessionManager: SessionManager, toolName: string, details: JsonObject) {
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

const OWN = "/s/me.jsonl.inbox";

void describe("children a session's transcript records (ADR 0006, Trust boundary)", () => {
	void it("reads single launches, batches, resumes and no-session children that this session started", () => {
		const session = SessionManager.inMemory("/repo");
		session.appendMessage({ role: "user", content: "go", timestamp: 0 });
		toolResult(session, "subagent", {
			id: "a1",
			name: "scout",
			agent: "worker",
			sessionFile: "/s/a1.jsonl",
			inbox: "/s/a1.jsonl.inbox",
			parentInbox: OWN,
			status: "started",
		});
		toolResult(session, "subagent", {
			status: "started",
			children: [
				{
					id: "b1",
					name: "fixer",
					agent: "reviewer",
					sessionFile: "/s/b1.jsonl",
					inbox: "/s/b1.jsonl.inbox",
					parentInbox: OWN,
				},
				{ id: "b2", name: "quiet", noSession: true, inbox: "/s/b2.jsonl.inbox", parentInbox: OWN },
			],
		});
		toolResult(session, "subagent_resume", {
			id: "a1",
			name: "scout",
			agent: "worker",
			sessionFile: "/s/a1.jsonl",
			inbox: "/s/a1.jsonl.inbox",
			parentInbox: OWN,
			status: "started",
		});

		assert.deepEqual(recordedChildren(session.getEntries(), OWN), [
			{ id: "a1", name: "scout", inbox: "/s/a1.jsonl.inbox", agent: "worker" },
			{ id: "b1", name: "fixer", inbox: "/s/b1.jsonl.inbox", agent: "reviewer" },
			{ id: "b2", name: "quiet", inbox: "/s/b2.jsonl.inbox", agent: undefined },
			{ id: "a1", name: "scout", inbox: "/s/a1.jsonl.inbox", agent: "worker" },
		]);
	});

	void it("skips launches another session made, records without a parent inbox, and other tools", () => {
		const session = SessionManager.inMemory("/repo");
		session.appendMessage({ role: "user", content: "go", timestamp: 0 });
		toolResult(session, "subagent", { id: "s1", inbox: "/s/s1.jsonl.inbox", parentInbox: "/s/parent.jsonl.inbox" });
		toolResult(session, "subagent", { id: "old", name: "old", sessionFile: "/s/old.jsonl", status: "started" });
		toolResult(session, "bash", { id: "x", inbox: "/s/x.jsonl.inbox", parentInbox: OWN });

		assert.deepEqual(recordedChildren(session.getEntries(), OWN), []);
	});
});
