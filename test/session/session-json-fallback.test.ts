import { describe, it } from "node:test";
import { assert } from "../support/index.ts";
import { runTypeboxBlockedProbe } from "../support/typebox-block.ts";

/**
 * Exercises every session-json wire reader through its plain-JSON fallback —
 * the copy that runs when this package cannot resolve `typebox`. The fallback
 * must recognize only what `JSON.parse` can produce, and must not be fooled by
 * own properties named `constructor` (valid JSON data that a data-property
 * read would shadow).
 */
const WIRE_READER_PROBE = `
const root = process.argv[2];
const { parseJson, isJsonObject, readJsonString, readJsonNumber, readPositiveJsonNumber, readJsonBoolean, readJsonStringArray, readJsonObject } =
	await import(new URL("src/session/session-json.ts", root));

const record = parseJson('{"a":1}');
const shadowed = parseJson('{"constructor":"shadow","a":2}');
const stringy = parseJson('"text"');

process.stdout.write(JSON.stringify({
	// Object recognition, including a record whose own "constructor" property shadows Object.prototype.constructor.
	objectRecord: isJsonObject(record),
	objectShadowed: isJsonObject(shadowed),
	shadowedConstructor: isJsonObject(shadowed) ? shadowed.constructor : null,
	rejected: [parseJson('[1]'), parseJson('null'), parseJson('"s"'), parseJson('7'), parseJson('true')].map((value) => isJsonObject(value)),

	// Strings, numbers, booleans: never coerced.
	stringValue: readJsonString(stringy),
	stringRejected: [parseJson('7'), parseJson('null'), parseJson('{}'), parseJson('[]'), parseJson('true')].map((value) => readJsonString(value)),
	numberValue: readJsonNumber(parseJson('5')),
	numberRejected: [parseJson('"5"'), parseJson('true'), parseJson('null'), parseJson('[]')].map((value) => readJsonNumber(value)),
	positiveValue: readPositiveJsonNumber(parseJson('1')),
	positiveRejected: [parseJson('0'), parseJson('-3'), parseJson('"2"'), parseJson('null')].map((value) => readPositiveJsonNumber(value)),
	booleanTrue: readJsonBoolean(parseJson('true')),
	booleanFalse: readJsonBoolean(parseJson('false')),
	booleanRejected: [parseJson('"true"'), parseJson('0'), parseJson('null'), parseJson('{}')].map((value) => readJsonBoolean(value)),

	// String lists are taken whole: non-string elements are dropped, not coerced.
	listMixed: readJsonStringArray(parseJson('["a", 1, null, "b", ["c"]]')),
	listEmpty: readJsonStringArray(parseJson('[]')),
	listRejected: [parseJson('{}'), parseJson('"arr"'), parseJson('null')].map((value) => readJsonStringArray(value)),

	// Absence and garbage both read as an empty object.
	absentAsEmpty: readJsonObject(parseJson('null')),
	garbageAsEmpty: readJsonObject(parseJson('"x"')),
	recordKept: readJsonObject(record),
}));
`;

void describe("session-json wire readers without typebox", () => {
	void it("reads every wire shape through the plain-JSON fallback, constructor-shadowed records included", async () => {
		const stdout = await runTypeboxBlockedProbe(WIRE_READER_PROBE);

		assert.deepEqual(JSON.parse(stdout), {
			objectRecord: true,
			objectShadowed: true,
			shadowedConstructor: "shadow",
			rejected: [false, false, false, false, false],

			stringValue: "text",
			stringRejected: [null, null, null, null, null],
			numberValue: 5,
			numberRejected: [null, null, null, null],
			positiveValue: 1,
			positiveRejected: [null, null, null, null],
			booleanTrue: true,
			booleanFalse: false,
			booleanRejected: [null, null, null, null],

			listMixed: ["a", "b"],
			listEmpty: [],
			listRejected: [null, null, null],

			absentAsEmpty: {},
			garbageAsEmpty: {},
			recordKept: { a: 1 },
		});
	});
});
