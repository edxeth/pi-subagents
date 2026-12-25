import { isJsonObject, type JsonObject, type JsonValue, readJsonString } from "./session-json.ts";

// WARNING: the last entry is the leaf, whatever its position in the tree: Pi appends each entry to the branch it is on.
export function activeBranch(entries: readonly JsonValue[]) {
	const objects = entries.filter(isJsonObject);
	const byId = new Map<string | undefined, JsonObject>(objects.map((entry) => [readJsonString(entry.id), entry]));
	const leafFirst = new Set<JsonObject>();

	byId.delete(undefined);

	for (let current = objects.at(-1); current && !leafFirst.has(current);) {
		leafFirst.add(current);
		current = byId.get(readJsonString(current.parentId));
	}

	return [...leafFirst].toReversed();
}
