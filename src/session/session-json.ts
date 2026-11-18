import { lazyTypeboxSchemas } from "../tools/optional-dependency.ts";

export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

export interface JsonObject {
	[key: string]: JsonValue | undefined;
}

const jsonSchemas = lazyTypeboxSchemas((Type) => ({
	jsonObject: Type.Object({}),
	string: Type.String(),
	finiteNumber: Type.Number(),
	positiveNumber: Type.Number({ exclusiveMinimum: 0 }),
	boolean: Type.Boolean(),
}));

function isJsonRecord(value: JsonValue | undefined): value is JsonObject {
	const typebox = jsonSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.jsonObject, value);

	return value instanceof Object && !Array.isArray(value);
}

function isJsonString(value: JsonValue | undefined): value is string {
	const typebox = jsonSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.string, value);

	return value != null && Object.getPrototypeOf(value) === String.prototype;
}

function isJsonNumber(value: JsonValue | undefined): value is number {
	const typebox = jsonSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.finiteNumber, value);

	return Number.isFinite(value) && Object.is(Number(value), value);
}

function isJsonPositiveNumber(value: JsonValue | undefined): value is number {
	const typebox = jsonSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.positiveNumber, value);

	return isJsonNumber(value) && value > 0;
}

function isJsonBoolean(value: JsonValue | undefined): value is boolean {
	const typebox = jsonSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.boolean, value);

	return value === true || value === false;
}

export function parseJson(text: string) {
	return JSON.parse(text) satisfies JsonValue;
}

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
	return isJsonRecord(value);
}

export function readJsonString(value: JsonValue | undefined) {
	return isJsonString(value) ? value : undefined;
}

export function readJsonNumber(value: JsonValue | undefined) {
	return isJsonNumber(value) ? value : undefined;
}

export function readPositiveJsonNumber(value: JsonValue | undefined) {
	return isJsonPositiveNumber(value) ? value : undefined;
}

export function readJsonBoolean(value: JsonValue | undefined) {
	return isJsonBoolean(value) ? value : undefined;
}

export function readJsonStringArray(value: JsonValue | undefined) {
	if (!Array.isArray(value)) return undefined;
	const strings: string[] = [];

	for (const element of value) {
		const text = readJsonString(element);

		if (text !== undefined) strings.push(text);
	}

	return strings;
}

export function readJsonObject(value: JsonValue | undefined) {
	return (isJsonObject(value) ? value : {}) satisfies JsonObject;
}
