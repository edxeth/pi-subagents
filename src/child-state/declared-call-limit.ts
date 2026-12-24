import { isJsonObject, type JsonValue, parseJson, readJsonNumber, readJsonString } from "../session/session-json.ts";

const CODEMODE_OPTIONS_PREFIX = "// @options:";

const MAX_TIMER_MS = 2_147_483_647;

function bashLimitMs(timeout: JsonValue | undefined) {
	const seconds = readJsonNumber(timeout);

	return seconds !== undefined && seconds > 0 ? Math.round(seconds * 1000) : undefined;
}

function codemodeLimitMs(code: JsonValue | undefined) {
	const source = readJsonString(code);

	if (source === undefined) return undefined;
	const firstLine = source.split("\n", 1)[0].replace(/\r$/, "").trimStart();

	if (!firstLine.startsWith(CODEMODE_OPTIONS_PREFIX)) return undefined;
	let options: JsonValue;

	try {
		options = parseJson(firstLine.slice(CODEMODE_OPTIONS_PREFIX.length).trim());
	} catch {
		return undefined;
	}

	if (!isJsonObject(options)) return undefined;
	const ms = readJsonNumber(options.timeout_ms);

	return ms !== undefined && Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMER_MS ? ms : undefined;
}

// WARNING: read the full arguments at call start; the recorded copy is cut at 2 KB and loses a trailing timeout.
export function declaredCallLimitMs(toolName: string, args: JsonValue | undefined) {
	if (!isJsonObject(args)) return undefined;

	if (toolName === "bash") return bashLimitMs(args.timeout);

	if (toolName === "codemode") return codemodeLimitMs(args.code);

	return undefined;
}
