// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isJsonObject, parseJson, readJsonNumber } from "../session-json.ts";

void describe("JSON readers", () => {
	void it("treats only non-array, non-null objects as objects", () => {
		assert.equal(isJsonObject(parseJson('{"a":1}')), true);

		for (const text of ["[]", "null", '"x"', "3", "true"]) {
			assert.equal(isJsonObject(parseJson(text)), false, text);
		}

		assert.equal(isJsonObject(undefined), false);
	});

	void it("reads finite numbers without coercion", () => {
		const record = parseJson('{"n":0,"s":"5","big":1e999,"z":0}');

		assert.ok(isJsonObject(record));
		assert.equal(readJsonNumber(record.n), 0);
		assert.equal(readJsonNumber(record.s), undefined);
		assert.equal(readJsonNumber(record.big), undefined);
	});

	void it("throws SyntaxError for malformed text", () => {
		assert.throws(() => parseJson("{"), SyntaxError);
	});
});
