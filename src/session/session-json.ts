export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

export interface JsonObject {
	[key: string]: JsonValue | undefined;
}

// WARNING: no typebox here: a child loads this module without it, and the session history index calls these guards per line of a large transcript.
export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
	return Object(value) === value && !Array.isArray(value);
}

function isJsonString(value: JsonValue | undefined): value is string {
	return value !== null && value !== undefined && Object.getPrototypeOf(value) === String.prototype;
}

function isJsonNumber(value: JsonValue | undefined): value is number {
	return Number.isFinite(value);
}

export function parseJson(text: string) {
	return JSON.parse(text) satisfies JsonValue;
}

export function readJsonString(value: JsonValue | undefined) {
	return isJsonString(value) ? value : undefined;
}

export function readJsonNumber(value: JsonValue | undefined) {
	return isJsonNumber(value) ? value : undefined;
}

export function readPositiveJsonNumber(value: JsonValue | undefined) {
	return isJsonNumber(value) && value > 0 ? value : undefined;
}

export function readJsonBoolean(value: JsonValue | undefined) {
	return value === true || value === false ? value : undefined;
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
