import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mixColors } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { agentTag } from "../../agents/agent-tag.ts";
import { SUBAGENT_PING_MESSAGE_TYPE, SUBAGENT_RESULT_MESSAGE_TYPE } from "../../child-run/outcome-report.ts";
import { envelopeBody, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "../message-envelope.ts";
import { ENVELOPE_RELATIONS } from "../tree/tree-view.ts";
import {
	completionFailed,
	completionLines,
	elapsedText,
	readCompletionDetails,
	sessionResumeFooter,
	stripSessionRef,
} from "./completion-view.ts";
import {
	createSubagentMessageBox,
	expandableLines,
	formatMessageBody,
	getContentText,
	pendingBox,
	subagentHeader,
	type ThemeLike,
} from "./message-box.ts";
import { messageNoun } from "./message-kinds.ts";

const PING_DETAILS_SCHEMA = Type.Object({
	name: Type.Optional(Type.String()),
	agent: Type.Optional(Type.String()),
	elapsed: Type.Optional(Type.Number()),
	sessionFile: Type.Optional(Type.String()),
	message: Type.Optional(Type.String()),
});

const INCOMING_MESSAGE_DETAILS_SCHEMA = Type.Object({
	letterId: Type.Optional(Type.String()),
	kind: Type.String(),
	relation: Type.Optional(Type.Union(ENVELOPE_RELATIONS.map((relation) => Type.Literal(relation)))),
	from: Type.Object({ name: Type.String(), agent: Type.String() }),
	replyTo: Type.Optional(Type.String()),
});

const RECEIVED_MESSAGE_ICON = "\u{1F4EC}";

const RECEIVED_MESSAGE_TINT = 0.22;

const PING_PREVIEW_LINES = 4;

function receivedMessageBackground(theme: ThemeLike) {
	const bg = mixColors(theme.colors.toolPendingBg, theme.colors.customMessageLabel, RECEIVED_MESSAGE_TINT);

	return (text: string) => theme.style(text, { bg });
}

export function registerSubagentMessageRenderers(pi: ExtensionAPI) {
	pi.registerMessageRenderer(SUBAGENT_RESULT_MESSAGE_TYPE, (message, options, theme) => {
		const details = readCompletionDetails(message);

		if (!details) return undefined;

		return createSubagentMessageBox(
			options,
			() => completionLines(getContentText(message.content), details, options, theme).join("\n"),
			(text) => theme.bg(completionFailed(details) ? "toolErrorBg" : "toolSuccessBg", text),
		);
	});

	pi.registerMessageRenderer(SUBAGENT_MESSAGE_CUSTOM_TYPE, (message, options, theme) => {
		const details = Value.Check(INCOMING_MESSAGE_DETAILS_SCHEMA, message.details) ? message.details : undefined;

		if (!details) return undefined;

		return createSubagentMessageBox(
			options,
			() => {
				const { letterId, kind, relation, from, replyTo } = details;
				const agentLabel = from.agent ? theme.fg("dim", ` ${agentTag(from.agent)}`) : "";
				const title = `${messageNoun(kind, replyTo)} received from`;
				const header = `${RECEIVED_MESSAGE_ICON} ${theme.fg("toolTitle", theme.bold(title))} ${theme.fg("accent", theme.bold(from.name))}${agentLabel}`;
				const content = getContentText(message.content);

				const body =
					letterId && relation ? (envelopeBody(content, { letterId, relation, from, replyTo }) ?? content) : content;

				return [header, ...formatMessageBody(body, options, theme)].join("\n");
			},
			receivedMessageBackground(theme),
		);
	});

	pi.registerMessageRenderer(SUBAGENT_PING_MESSAGE_TYPE, (message, options, theme) => {
		const details = Value.Check(PING_DETAILS_SCHEMA, message.details) ? message.details : undefined;

		if (!details) return undefined;

		return pendingBox(options, theme, () => {
			const outcome = `needs help ${theme.fg("dim", `(${elapsedText(details.elapsed)})`)}`;
			const body = stripSessionRef(details.message ?? getContentText(message.content));

			return [
				subagentHeader(theme, theme.fg("accent", "?"), details.name ?? "subagent", details.agent, outcome),
				...expandableLines(body, options, theme, PING_PREVIEW_LINES),
				...sessionResumeFooter(options, details.sessionFile, theme),
			];
		});
	});
}
