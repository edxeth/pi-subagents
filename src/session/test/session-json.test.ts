// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	isJsonObject,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonObject,
	readJsonString,
	readJsonStringArray,
	readPositiveJsonNumber,
} from "../session-json.ts";

void describe("JSON readers", () => {
	void it("treats only non-array, non-null objects as objects", () => {
		assert.equal(isJsonObject(parseJson('{"a":1}')), true);

		for (const text of ["[]", "null", '"x"', "3", "true"]) {
			assert.equal(isJsonObject(parseJson(text)), false, text);
		}

		assert.equal(isJsonObject(undefined), false);
	});

	void it("reads zero as a number and drops one that is not finite", () => {
		const record = parseJson('{"n":0,"big":1e999}');

		assert.ok(isJsonObject(record));
		assert.equal(readJsonNumber(record.n), 0);
		assert.equal(readJsonNumber(record.big), undefined);
	});

	void it("recognizes a record whose own constructor field shadows Object's", () => {
		const record = parseJson('{"constructor":"shadow","a":2}');

		assert.equal(isJsonObject(record), true);
		assert.deepEqual(readJsonObject(record), { constructor: "shadow", a: 2 });
	});

	for (const [kind, read, accepted, rejected] of [
		["string", readJsonString, '"text"', ["7", "null", "{}", "[]", "true"]],
		["number", readJsonNumber, "5", ['"5"', "true", "null", "[]"]],
		["positive number", readPositiveJsonNumber, "1", ["0", "-3", '"2"', "null"]],
		["boolean", readJsonBoolean, "false", ['"true"', "0", "null", "{}"]],
	] as const) {
		void it("reads a " + kind + " and drops every other value instead of coercing it", () => {
			assert.equal(read(parseJson(accepted)), JSON.parse(accepted));

			for (const text of rejected) assert.equal(read(parseJson(text)), undefined, text);
		});
	}

	void it("keeps the strings of a list and drops its other elements", () => {
		assert.deepEqual(readJsonStringArray(parseJson('["a", 1, null, "b", ["c"]]')), ["a", "b"]);
		assert.deepEqual(readJsonStringArray(parseJson("[]")), []);

		for (const text of ["{}", '"arr"', "null"]) assert.equal(readJsonStringArray(parseJson(text)), undefined, text);
	});

	void it("reads a value that is no object as an empty one", () => {
		assert.deepEqual(readJsonObject(parseJson("null")), {});
		assert.deepEqual(readJsonObject(parseJson('"x"')), {});
	});
});
