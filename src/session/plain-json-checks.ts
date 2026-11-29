import type { JsonObject, JsonValue } from "./session-json.ts";

export function isPlainObject(value: JsonValue | undefined): value is JsonObject {
	return value instanceof Object && !Array.isArray(value);
}

function isPlainString(value: JsonValue | undefined): value is string {
	return value !== null && value !== undefined && Object.getPrototypeOf(value) === String.prototype;
}

function isPlainNumber(value: JsonValue | undefined): value is number {
	return Number.isFinite(value) && Object.is(Number(value), value);
}

export function plainString(value: JsonValue | undefined) {
	return isPlainString(value) ? value : undefined;
}

export function plainNumber(value: JsonValue | undefined) {
	return isPlainNumber(value) ? value : undefined;
}

export function plainBoolean(value: JsonValue | undefined) {
	return value === true || value === false ? value : undefined;
}
