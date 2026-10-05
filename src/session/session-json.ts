import { loadOptionalTypebox } from "../tools/optional-dependency.ts";

/** A value JSON can represent. `JSON.parse` only produces these. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

/** A JSON object. Properties may be absent at runtime even when a reader expects them. */
export interface JsonObject {
	[key: string]: JsonValue | undefined;
}

// Validated through the optional loader, never a static import: this module is
// part of the child extension graph, which must still load when typebox cannot
// be resolved.
const typebox = loadOptionalTypebox();

const JSON_OBJECT_SCHEMA = typebox?.Type?.Object({});

const STRING_SCHEMA = typebox?.Type?.String();

const FINITE_NUMBER_SCHEMA = typebox?.Type?.Number();

const POSITIVE_NUMBER_SCHEMA = typebox?.Type?.Number({ exclusiveMinimum: 0 });

const BOOLEAN_SCHEMA = typebox?.Type?.Boolean();

/** True for a non-array, non-null JSON object. */
function isJsonRecord(value: JsonValue | undefined): value is JsonObject {
	if (JSON_OBJECT_SCHEMA && typebox?.Value?.Check) return typebox.Value.Check(JSON_OBJECT_SCHEMA, value);

	// Plain-JSON fallback: prototype checks only — JSON data may carry own
	// properties named "constructor", and JSON.parse never produces arrays here.
	return value instanceof Object && !Array.isArray(value);
}

/** True for a JSON string. */
function isJsonString(value: JsonValue | undefined): value is string {
	if (STRING_SCHEMA && typebox?.Value?.Check) return typebox.Value.Check(STRING_SCHEMA, value);

	// Plain-JSON fallback: only strings have String.prototype as their direct prototype.
	return value != null && Object.getPrototypeOf(value) === String.prototype;
}

/** True for a finite JSON number. */
function isJsonNumber(value: JsonValue | undefined): value is number {
	if (FINITE_NUMBER_SCHEMA && typebox?.Value?.Check) return typebox.Value.Check(FINITE_NUMBER_SCHEMA, value);

	// Plain-JSON fallback: Number rewrites only actual numbers into themselves.
	return Number.isFinite(value) && Object.is(Number(value), value);
}

/** True for a JSON number greater than zero. */
function isJsonPositiveNumber(value: JsonValue | undefined): value is number {
	if (POSITIVE_NUMBER_SCHEMA && typebox?.Value?.Check) return typebox.Value.Check(POSITIVE_NUMBER_SCHEMA, value);

	return isJsonNumber(value) && value > 0;
}

/** True for a JSON boolean. */
function isJsonBoolean(value: JsonValue | undefined): value is boolean {
	if (BOOLEAN_SCHEMA && typebox?.Value?.Check) return typebox.Value.Check(BOOLEAN_SCHEMA, value);

	// Plain-JSON fallback: booleans are the only values equal to exactly one of the two literals.
	return value === true || value === false;
}

/**
 * Parse one JSON text. Throws `SyntaxError` on malformed input.
 *
 * The result is the wire value, not a validated domain record. Callers narrow
 * it with the readers below before trusting any field.
 */
export function parseJson(text: string): JsonValue {
	return JSON.parse(text);
}

/** True for a non-array, non-null JSON object. */
export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
	return isJsonRecord(value);
}

/** The value when it is a JSON string, otherwise undefined. Never coerces. */
export function readJsonString(value: JsonValue | undefined): string | undefined {
	return isJsonString(value) ? value : undefined;
}

/** The value when it is a JSON number, otherwise undefined. Never coerces. */
export function readJsonNumber(value: JsonValue | undefined): number | undefined {
	return isJsonNumber(value) ? value : undefined;
}

/** The value when it is a JSON number greater than zero, otherwise undefined. */
export function readPositiveJsonNumber(value: JsonValue | undefined): number | undefined {
	return isJsonPositiveNumber(value) ? value : undefined;
}

/** The value when it is a JSON boolean, otherwise undefined. Never coerces. */
export function readJsonBoolean(value: JsonValue | undefined): boolean | undefined {
	return isJsonBoolean(value) ? value : undefined;
}

/** The string elements of a JSON array, or undefined when the value is not an array. */
export function readJsonStringArray(value: JsonValue | undefined): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const strings: string[] = [];

	for (const element of value) {
		const text = readJsonString(element);

		if (text !== undefined) strings.push(text);
	}

	return strings;
}

/** The value as a JSON object, otherwise an empty object. Use where absence and garbage mean the same. */
export function readJsonObject(value: JsonValue | undefined): JsonObject {
	return isJsonObject(value) ? value : {};
}
