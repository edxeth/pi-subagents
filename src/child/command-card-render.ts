import { type ExtensionAPI, highlightCode } from "@earendil-works/pi-coding-agent";
import { expandableLines, getContentText, pendingBox, type ThemeLike } from "../messaging/tool/message-box.ts";
import {
	type JsonObject,
	type JsonValue,
	readJsonObject,
	readJsonString,
	readJsonStringArray,
} from "../session/session-json.ts";
import { untrustedText } from "../text/plain-text.ts";

export type Highlight = (code: string, language: string) => string[];

function commandLine(command: string, theme: ThemeLike, highlight: Highlight) {
	const line = untrustedText(command);

	return `${theme.fg("toolTitle", "$")} ${highlight(line, "bash")[0] ?? line}`;
}

// WARNING: loads pi-tui, so a child imports this module only when such a message is due or already in its session.
export function registerCommandCard(
	pi: Pick<ExtensionAPI, "registerMessageRenderer">,
	customType: string,
	titleOf: (details: JsonObject) => string,
	highlight: Highlight = highlightCode,
) {
	pi.registerMessageRenderer<JsonValue>(customType, (message, options, theme) => {
		const details = readJsonObject(message.details);
		const headline = readJsonString(details.headline);
		const commands = readJsonStringArray(details.commands) ?? [];
		const title = theme.fg("toolTitle", theme.bold(titleOf(details)));
		const what = headline === undefined ? "" : ` ${theme.fg("dim", "—")} ${untrustedText(headline)}`;

		return pendingBox(options, theme, () => [
			`${theme.fg("warning", "!")} ${title}${what}`,
			...commands.map((command) => commandLine(command, theme, highlight)),
			...expandableLines(untrustedText(getContentText(message.content)), options, theme, 0),
		]);
	});
}
