import { Type } from "typebox";
import { Value } from "typebox/value";

export type CliJson = null | boolean | number | string | CliJson[] | CliJsonObject;

export interface CliJsonObject {
	[key: string]: CliJson | undefined;
}

const JSON_OBJECT_SCHEMA = Type.Object({});

const NON_EMPTY_STRING_SCHEMA = Type.String({ minLength: 1 });

const FINITE_NUMBER_SCHEMA = Type.Number();

export function parseCliJson(text: string) {
	return JSON.parse(text);
}

export function isCliJsonObject(value: CliJson | undefined): value is CliJsonObject {
	return Value.Check(JSON_OBJECT_SCHEMA, value);
}

export function stringField(record: CliJsonObject, field: string) {
	const value = record[field];

	return Value.Check(NON_EMPTY_STRING_SCHEMA, value) ? value : undefined;
}

export function numberField(record: CliJsonObject, field: string) {
	const value = record[field];

	return Value.Check(FINITE_NUMBER_SCHEMA, value) ? value : undefined;
}
