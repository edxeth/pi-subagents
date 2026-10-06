import { getSubagentActivityStartIndex, SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE } from "../../src/session/session-files.ts";
import { assert, describe, it } from "../support/index.ts";

function launchMarkerEntry(id: string) {
	return { type: "custom", customType: SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE, id, parentId: null };
}

void describe("getSubagentActivityStartIndex", () => {
	void it("returns 0 for an empty entry list", () => {
		assert.equal(getSubagentActivityStartIndex([]), 0);
	});

	void it("returns 0 when no entry carries the launch metadata marker", () => {
		const entries = [
			{ type: "session", id: "s1" },
			{ type: "message", id: "m1", message: { role: "user", content: [] } },
		];

		assert.equal(getSubagentActivityStartIndex(entries), 0);
	});

	void it("returns the index just after the latest marker", () => {
		const entries = [
			{ type: "session", id: "s1" },
			launchMarkerEntry("seed-1"),
			{ type: "message", id: "m1", message: { role: "user", content: [] } },
		];

		assert.equal(getSubagentActivityStartIndex(entries), 2);
	});

	void it("prefers the last marker when several exist", () => {
		const entries = [launchMarkerEntry("seed-1"), { type: "message", id: "m1" }, launchMarkerEntry("seed-2")];

		assert.equal(getSubagentActivityStartIndex(entries), 3);
	});

	void it("ignores custom entries that are not launch metadata", () => {
		const entries = [
			{ type: "custom", customType: "subagent_roster", id: "roster-1" },
			{ type: "custom", id: "no-type-field" },
		];

		assert.equal(getSubagentActivityStartIndex(entries), 0);
	});

	void it("skips entries that are not objects at all", () => {
		const entries = ["not-an-object", 42, launchMarkerEntry("seed-1")];

		assert.equal(getSubagentActivityStartIndex(entries), 3);
	});
});
