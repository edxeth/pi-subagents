// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./index.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { describe, it } from "node:test";
import { createTestDir, removeCreatedTestDir } from "./fixture-kit.ts";

void describe("fixture root cleanup", () => {
	void it("creates registered roots under the subagents-test prefix", () => {
		const root = createTestDir();

		try {
			assert.ok(existsSync(root));
			assert.match(basename(root), /^subagents-test-/);
		} finally {
			removeCreatedTestDir(root);
		}

		assert.equal(existsSync(root), false, "removeCreatedTestDir removes the named root");
	});

	void it("removes one named root without touching other created roots", () => {
		const first = createTestDir();
		const second = createTestDir();

		try {
			removeCreatedTestDir(first);
			assert.equal(existsSync(first), false);
			assert.ok(existsSync(second), "the other created root stays until its own removal");
		} finally {
			removeCreatedTestDir(second);
		}
	});

	void it("keeps creating fresh roots after a removal", () => {
		const first = createTestDir();
		removeCreatedTestDir(first);
		const second = createTestDir();

		try {
			assert.notEqual(first, second);
			assert.ok(existsSync(second));
		} finally {
			removeCreatedTestDir(second);
		}
	});
});
