import { readFileSync } from "node:fs";
import { isJsonObject, parseJson, readJsonString } from "../../session/session-json.ts";
import type { VerifiedRunManifest } from "./types.ts";

const MAX_LINEAGE_DEPTH = 8;

function readSessionHeader(file: string) {
	try {
		const header = parseJson(readFileSync(file, "utf8").split("\n", 1)[0] ?? "");

		return isJsonObject(header) && header.type === "session" ? header : null;
	} catch {
		// WARNING: a recipient is an authority to receive the report, so a lineage nobody can read adds none.
		return null;
	}
}

export function resolveAuthorizedRecipients(originSessionFile: string | undefined, originSessionId: string) {
	if (!originSessionId) return [];
	const recipients = [originSessionId];

	if (!originSessionFile) return recipients;
	const visited = new Set([originSessionFile]);
	let header = readSessionHeader(originSessionFile);

	if (header?.id !== originSessionId) return recipients;

	for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
		const parentFile = readJsonString(header?.parentSession);

		if (!parentFile || visited.has(parentFile)) break;
		visited.add(parentFile);
		header = readSessionHeader(parentFile);
		const parentId = readJsonString(header?.id);

		if (parentId === undefined) break;

		if (!recipients.includes(parentId)) recipients.push(parentId);
	}

	return recipients;
}

export function authorizedRecipientIds(manifest: VerifiedRunManifest) {
	const { authorizedRecipients, parentSessionId } = manifest.request;

	if (authorizedRecipients && authorizedRecipients.length > 0) return authorizedRecipients;

	return parentSessionId ? [parentSessionId] : [];
}
