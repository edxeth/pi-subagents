import type { TObject } from "typebox";
import { Value } from "typebox/value";
import { getEntries } from "./session.ts";
import {
	DESCRIPTIVE_LAUNCH_FIELDS,
	isResumeMode,
	isSubagentLaunchMarker,
	POLICY_LAUNCH_FIELDS,
	STORED_LAUNCH_METADATA,
	type StoredSubagentLaunchMetadata,
} from "./session-files.ts";
import { isJsonObject, type JsonObject, type JsonValue, readJsonObject, readJsonStringArray } from "./session-json.ts";

function splitFields(schema: TObject, data: JsonObject) {
	const valid: JsonObject = {};
	const invalid: string[] = [];

	for (const [field, fieldSchema] of Object.entries(schema.properties)) {
		const value = data[field];

		if (value === undefined) continue;

		if (Value.Check(fieldSchema, value)) valid[field] = value;
		else invalid.push(field);
	}

	return { valid, invalid };
}

function decodeLaunchMetadata(data: JsonValue | undefined) {
	if (!isJsonObject(data) || data.version !== 1 || !isResumeMode(data.mode)) return undefined;
	const spawnableAgents = readJsonStringArray(data.spawnableAgents) ?? data.spawnableAgents;
	const descriptive = splitFields(DESCRIPTIVE_LAUNCH_FIELDS, { ...data, spawnableAgents });
	const policy = splitFields(POLICY_LAUNCH_FIELDS, data);
	const metadata: JsonObject = { version: 1, mode: data.mode, ...descriptive.valid, ...policy.valid };

	if (policy.invalid.length > 0) metadata.invalidPolicyFields = policy.invalid;

	Value.Assert(STORED_LAUNCH_METADATA, metadata);

	return metadata satisfies StoredSubagentLaunchMetadata;
}

export function assertStoredPolicyValid(metadata: StoredSubagentLaunchMetadata | undefined) {
	if (!metadata?.invalidPolicyFields) return;

	throw new Error(
		`Cannot resume: stored launch metadata has an invalid ${metadata.invalidPolicyFields.join(", ")} policy field, ` +
			"so the child's launch policy is unknown. Refusing to launch without it.",
	);
}

export function readSubagentLaunchMetadataEntries(path: string) {
	try {
		return getEntries(path).flatMap((entry) => {
			const { data } = readJsonObject(entry);

			return isSubagentLaunchMarker(entry) ? (decodeLaunchMetadata(data) ?? []) : [];
		}) satisfies StoredSubagentLaunchMetadata[];
	} catch {
		return [] satisfies StoredSubagentLaunchMetadata[];
	}
}

export function readSubagentLaunchMetadata(path: string) {
	return readSubagentLaunchMetadataEntries(path)[0] satisfies StoredSubagentLaunchMetadata | undefined;
}
