import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { booleanField, isCliJsonObject, numberField, parseCliJson, stringField } from "../../src/mux/cli-json.ts";

void describe("multiplexer CLI JSON readers", () => {
	void it("treats only non-array, non-null objects as objects", () => {
		assert.equal(isCliJsonObject(parseCliJson('{"a":1}')), true);

		for (const text of ["[]", "null", '"x"', "3", "true"]) {
			assert.equal(isCliJsonObject(parseCliJson(text)), false, text);
		}

		assert.equal(isCliJsonObject(undefined), false);
	});

	void it("reads a non-empty string field and drops empty or mistyped values", () => {
		const record = parseCliJson('{"a":"x","b":"","c":1,"d":null}');

		assert.ok(isCliJsonObject(record));
		assert.equal(stringField(record, "a"), "x");

		for (const field of ["b", "c", "d", "missing"]) {
			assert.equal(stringField(record, field), undefined, field);
		}
	});

	void it("reads finite numbers and booleans without coercion", () => {
		const record = parseCliJson('{"n":0,"s":"5","big":1e999,"t":true,"u":"true","z":0}');

		assert.ok(isCliJsonObject(record));
		assert.equal(numberField(record, "n"), 0);
		assert.equal(numberField(record, "s"), undefined);
		assert.equal(numberField(record, "big"), undefined);
		assert.equal(booleanField(record, "t"), true);
		assert.equal(booleanField(record, "u"), undefined);
		assert.equal(booleanField(record, "z"), undefined);
	});

	void it("throws SyntaxError for malformed text", () => {
		assert.throws(() => parseCliJson("{"), SyntaxError);
	});
});
