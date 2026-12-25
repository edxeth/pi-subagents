import { isJsonObject, type JsonValue, readJsonString } from "./session-json.ts";

type ContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; mimeType: string | undefined; data: string | undefined };

// WARNING: Pi stores a message's content as one string or as a list of blocks; blocks other than text and images (thinking, tool calls) are left out.
export function contentBlocks(content: JsonValue | undefined) {
	const plain = readJsonString(content);

	if (plain !== undefined) return [{ type: "text", text: plain }] satisfies ContentBlock[];
	const blocks: ContentBlock[] = [];

	if (!Array.isArray(content)) return blocks;

	for (const block of content) {
		if (!isJsonObject(block)) continue;

		if (block.type === "text") blocks.push({ type: "text", text: readJsonString(block.text) ?? "" });
		else if (block.type === "image")
			blocks.push({ type: "image", mimeType: readJsonString(block.mimeType), data: readJsonString(block.data) });
	}

	return blocks;
}
