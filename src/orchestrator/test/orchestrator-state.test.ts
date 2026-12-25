import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, it } from "node:test";
import { appendOrchestratorSessionState, readOrchestratorSessionState } from "../orchestrator-state.ts";
import type { JsonValue } from "../../session/session-json.ts";
import { assert } from "../../../test/support/index.ts";

function customEntry(id: string, customType: string, data: JsonValue) {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-06-01T00:00:00.000Z",
		customType,
		data,
	} satisfies SessionEntry;
}

function stateEntry(id: string, data: JsonValue) {
	return customEntry(id, "pi-subagents:orchestrator", data) satisfies SessionEntry;
}

void describe("orchestrator session state", () => {
	void it("reads the latest valid state and ignores invalid, foreign and non-custom entries", () => {
		const branch: SessionEntry[] = [
			stateEntry("a", { version: 1, enabled: true }),
			stateEntry("b", { version: 2, enabled: false }),
			stateEntry("c", { version: 1, enabled: "no" }),
			stateEntry("d", "not an object"),
			stateEntry("e", null),
			customEntry("f", "other", { version: 1, enabled: false }),
			{ type: "label", id: "g", parentId: null, timestamp: "2026-06-01T00:00:00.000Z", targetId: "a", label: "x" },
		];

		assert.deepEqual(readOrchestratorSessionState(branch), { enabled: true });
	});

	void it("keeps only string tool names, once each, and treats a non-array list as absent", () => {
		assert.deepEqual(
			readOrchestratorSessionState([
				stateEntry("a", { version: 1, enabled: true, activeTools: ["read", 3, "bash", "read", null] }),
			]),
			{ enabled: true, activeTools: ["read", "bash"] },
		);
		assert.deepEqual(
			readOrchestratorSessionState([stateEntry("a", { version: 1, enabled: false, activeTools: "read" })]),
			{ enabled: false },
		);
	});

	void it("lets the last valid entry win over earlier ones", () => {
		assert.deepEqual(
			readOrchestratorSessionState([
				stateEntry("a", { version: 1, enabled: true, activeTools: ["read"] }),
				stateEntry("b", { version: 1, enabled: false }),
			]),
			{ enabled: false },
		);
	});

	void it("appends a versioned payload the reader accepts", () => {
		const session = SessionManager.inMemory();

		const lastEntry = () => {
			const entry = session.getBranch().at(-1);
			assert.ok(entry?.type === "custom");

			return { customType: entry.customType, data: entry.data };
		};

		appendOrchestratorSessionState(session, true, ["read", "read", "bash"]);
		assert.deepEqual(lastEntry(), {
			customType: "pi-subagents:orchestrator",
			data: { version: 1, enabled: true, activeTools: ["read", "bash"] },
		});
		assert.deepEqual(readOrchestratorSessionState(session.getBranch()), {
			enabled: true,
			activeTools: ["read", "bash"],
		});

		appendOrchestratorSessionState(session, false);
		assert.deepEqual(lastEntry().data, { version: 1, enabled: false });
	});
});
