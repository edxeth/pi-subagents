import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MessageLogEntry } from "../../src/messaging/tree/tree-directory.ts";

// WARNING: README ("Messaging anyone in the tree") documents log.jsonl for the user; nothing in src/ reads it back.
export function readMessageLog(directory: string) {
	const path = join(directory, "log.jsonl");

	if (!existsSync(path)) return [];

	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const entry: MessageLogEntry = JSON.parse(line);

			// WARNING: JSON drops an undefined id; the entry type always has the key.
			entry.id ??= undefined;

			return entry;
		});
}
