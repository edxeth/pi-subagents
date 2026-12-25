// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stringField } from "../herdr-cli.ts";

void describe("multiplexer CLI reply fields", () => {
	void it("reads a non-empty string field and drops empty or mistyped values", () => {
		const record = { a: "x", b: "", c: 1, d: null };

		assert.equal(stringField(record, "a"), "x");

		for (const field of ["b", "c", "d", "missing"]) {
			assert.equal(stringField(record, field), undefined, field);
		}
	});
});
