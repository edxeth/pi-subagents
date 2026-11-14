import { Type } from "typebox";
import { Value } from "typebox/value";

/** A value JSON can represent. `JSON.parse` only produces these. */
export type CliJson = null | boolean | number | string | CliJson[] | CliJsonObject;

/** A JSON object. Properties may be absent at runtime even when a reader expects them. */
export interface CliJsonObject {
	[key: string]: CliJson | undefined;
}

const JSON_OBJECT_SCHEMA = Type.Object({});

const NON_EMPTY_STRING_SCHEMA = Type.String({ minLength: 1 });

const FINITE_NUMBER_SCHEMA = Type.Number();

const BOOLEAN_SCHEMA = Type.Boolean();

/** Parse JSON printed by a Herdr CLI (herdr-core, herdr-app). Throws `SyntaxError` on malformed text. */
export function parseCliJson(text: string): CliJson {
	return JSON.parse(text);
}

/** True for a non-array, non-null JSON object. */
export function isCliJsonObject(value: CliJson | undefined): value is CliJsonObject {
	return Value.Check(JSON_OBJECT_SCHEMA, value);
}

/** Read a non-empty string field; anything else is absent. */
export function stringField(record: CliJsonObject, field: string): string | undefined {
	const value = record[field];

	return Value.Check(NON_EMPTY_STRING_SCHEMA, value) ? value : undefined;
}

/** Read a finite number field; anything else is absent. */
export function numberField(record: CliJsonObject, field: string): number | undefined {
	const value = record[field];

	return Value.Check(FINITE_NUMBER_SCHEMA, value) ? value : undefined;
}

/** Read a boolean field; anything else is absent. */
export function booleanField(record: CliJsonObject, field: string): boolean | undefined {
	const value = record[field];

	return Value.Check(BOOLEAN_SCHEMA, value) ? value : undefined;
}
