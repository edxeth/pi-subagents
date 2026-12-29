import { isJsonObject, parseJson, readJsonString } from "../session/session-json.ts";

// WARNING: the child's recorder cuts long arguments, so they can be cut JSON: those are shown as they are.
function recordedArgs(args: string) {
	try {
		return parseJson(args);
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}
}

export function recordedCallText(args: string) {
	const fields = recordedArgs(args);
	const command = isJsonObject(fields) ? readJsonString(fields.command) : undefined;

	if (command !== undefined) return { text: command, language: "bash" };
	const code = isJsonObject(fields) ? readJsonString(fields.code) : undefined;

	return code === undefined ? { text: args, language: undefined } : { text: code, language: "javascript" };
}
