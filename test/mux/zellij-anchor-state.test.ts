import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
	readZellijPlacementState,
	resetZellijPlacementState,
	writeZellijPlacementState,
} from "../../src/mux/zellij-anchor-state.ts";

const SESSION = `anchor-state-test-${process.pid}`;

function stateFile(): string {
	return join(tmpdir(), `pi-zellij-placement-${SESSION}.json`);
}

const EMPTY_STATE = { version: 1, groups: {} };

void describe("zellij placement state file", () => {
	afterEach(() => resetZellijPlacementState(SESSION));

	void it("round-trips owned groups", () => {
		const state = {
			version: 1 as const,
			groups: { a: { policy: "right-stack" as const, parentPaneId: 10, paneIds: [11, 12], tabId: 2 } },
		};

		writeZellijPlacementState(state, SESSION);

		assert.deepEqual(readZellijPlacementState(SESSION), state);
	});

	void it("keeps a group whose parent pane id was serialized as null", () => {
		// JSON.stringify writes a non-finite parentPaneId as null; the group still owns its panes.
		writeFileSync(
			stateFile(),
			'{"version":1,"groups":{"a":{"policy":"auto","parentPaneId":null,"paneIds":[3]}}}',
			"utf8",
		);

		assert.deepEqual(readZellijPlacementState(SESSION).groups.a.paneIds, [3]);
	});

	void it("starts empty when the file is missing, unparsable or has another version", () => {
		assert.deepEqual(readZellijPlacementState(SESSION), EMPTY_STATE);
		writeFileSync(stateFile(), "{", "utf8");
		assert.deepEqual(readZellijPlacementState(SESSION), EMPTY_STATE);
		writeFileSync(stateFile(), '{"version":2,"groups":{}}', "utf8");
		assert.deepEqual(readZellijPlacementState(SESSION), EMPTY_STATE);
		writeFileSync(stateFile(), '{"version":1}', "utf8");
		assert.deepEqual(readZellijPlacementState(SESSION), EMPTY_STATE);
	});

	void it("drops only malformed groups and keeps the ownership of valid ones", () => {
		const valid = { policy: "down-stack", parentPaneId: 4, paneIds: [8, 9], tabId: 1 };
		writeFileSync(
			stateFile(),
			JSON.stringify({
				version: 1,
				groups: {
					badPaneIds: { policy: "auto", paneIds: "7" },
					valid,
					badPolicy: { policy: "sideways", paneIds: [1] },
					notAnObject: 5,
				},
			}),
			"utf8",
		);

		assert.deepEqual(readZellijPlacementState(SESSION), { version: 1, groups: { valid } });
	});
});
