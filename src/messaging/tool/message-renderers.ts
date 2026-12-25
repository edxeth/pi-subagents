import { type ExtensionAPI, highlightCode } from "@earendil-works/pi-coding-agent";
import { mixColors } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { agentTag } from "../../agents/agent-tag.ts";
import { ATTENTION_ALERT_MESSAGE_TYPE } from "../../alerts/alert-message.ts";
import type { ChildAlertDetails } from "../../alerts/child-alerts.ts";
import { formatAlertSilence } from "../../alerts/idle-alerts.ts";
import type { OwnJobsAlertDetails } from "../../alerts/own-job-alerts.ts";
import { untrustedText } from "../../observe/subagent-status-safe-display.ts";
import { envelopeBody, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "../message-envelope.ts";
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
	type RenderOptions,
	subagentHeader,
	type ThemeLike,
} from "./message-box.ts";
import { messageNoun } from "./message-kinds.ts";

type StreakAlert = Extract<ChildAlertDetails, { count: number }>;

type IdleAlert = Extract<ChildAlertDetails, { reason: "idle" }>;

type ParkedAlert = Extract<ChildAlertDetails, { reason: "parked" }>;

const PING_DETAILS_SCHEMA = Type.Object({
	name: Type.Optional(Type.String()),
	agent: Type.Optional(Type.String()),
	elapsed: Type.Optional(Type.Number()),
	sessionFile: Type.Optional(Type.String()),
	message: Type.Optional(Type.String()),
});

const STREAK_ALERT_DETAILS_SCHEMA = Type.Object({
	name: Type.String(),
	agent: Type.Optional(Type.String()),
	reason: Type.Union([Type.Literal("same-result"), Type.Literal("same-failure")]),
	tool: Type.String(),
	count: Type.Number(),
});

const IDLE_ALERT_DETAILS_SCHEMA = Type.Object({
	name: Type.String(),
	agent: Type.Optional(Type.String()),
	reason: Type.Literal("idle"),
	tool: Type.String(),
	args: Type.String(),
	silenceMs: Type.Number(),
	thresholdMs: Type.Number(),
});

const PARKED_ALERT_DETAILS_SCHEMA = Type.Object({
	name: Type.String(),
	agent: Type.Optional(Type.String()),
	reason: Type.Literal("parked"),
	silenceMs: Type.Number(),
	thresholdMs: Type.Number(),
	jobIds: Type.Array(Type.String()),
});

const OWN_JOBS_ALERT_DETAILS_SCHEMA = Type.Object({
	reason: Type.Literal("own-jobs"),
	silenceMs: Type.Number(),
	thresholdMs: Type.Number(),
	jobIds: Type.Array(Type.String()),
});

const INCOMING_MESSAGE_DETAILS_SCHEMA = Type.Object({
	letterId: Type.Optional(Type.String()),
	kind: Type.String(),
	relation: Type.Optional(
		Type.Union([
			Type.Literal("parent"),
			Type.Literal("child"),
			Type.Literal("descendant"),
			Type.Literal("sibling"),
			Type.Literal("other"),
		]),
	),
	from: Type.Object({ name: Type.String(), agent: Type.String() }),
	replyTo: Type.Optional(Type.String()),
});

const RECEIVED_MESSAGE_ICON = "\u{1F4EC}";

const RECEIVED_MESSAGE_TINT = 0.22;

const PING_PREVIEW_LINES = 4;

const STREAK_PREVIEW_LINES = 1;

const SILENCE_PREVIEW_LINES = 0;

type Highlight = (code: string, language: string) => string[];

function getContentText(content: string | unknown[]) {
	return Array.isArray(content) ? "" : content;
}

function receivedMessageBackground(theme: ThemeLike) {
	const bg = mixColors(theme.colors.toolPendingBg, theme.colors.customMessageLabel, RECEIVED_MESSAGE_TINT);

	return (text: string) => theme.style(text, { bg });
}

function pendingBox(options: RenderOptions, theme: ThemeLike, draw: () => string[]) {
	return createSubagentMessageBox(
		options,
		() => draw().join("\n"),
		(text) => theme.bg("toolPendingBg", text),
	);
}

function alertHeader(theme: ThemeLike, name: string, agent: string | undefined, what: string) {
	return subagentHeader(theme, theme.fg("warning", "!"), untrustedText(name), agent && untrustedText(agent), what);
}

const IDLE_CALL_SCHEMA = Type.Object({ command: Type.Optional(Type.String()), code: Type.Optional(Type.String()) });

// WARNING: the alert caps a call's arguments, so they can be cut JSON or no JSON at all.
function idleAlertCall(args: string) {
	let parsed: unknown;

	try {
		parsed = JSON.parse(args);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}

	const fields = Value.Check(IDLE_CALL_SCHEMA, parsed) ? parsed : {};
	const language = fields.command !== undefined ? "bash" : fields.code !== undefined ? "javascript" : undefined;
	const text = fields.command ?? fields.code ?? args;

	return { language, line: untrustedText(text.split("\n").find((line) => line.trim() !== "") ?? "") };
}

function idleAlertLines(
	details: Pick<IdleAlert, "name" | "agent" | "tool" | "args" | "silenceMs" | "thresholdMs">,
	theme: ThemeLike,
	highlight: Highlight,
) {
	const silence = formatAlertSilence(details.silenceMs, details.thresholdMs);
	const call = idleAlertCall(details.args);
	const code = call.language ? (highlight(call.line, call.language)[0] ?? call.line) : theme.fg("muted", call.line);

	return [
		alertHeader(theme, details.name, details.agent, `no activity ${silence}`),
		`${theme.fg("toolTitle", untrustedText(details.tool))}  ${code}`,
	];
}

function parkedAlertLine(
	name: string,
	agent: string | undefined,
	details: Pick<ParkedAlert | OwnJobsAlertDetails, "silenceMs" | "thresholdMs" | "jobIds">,
	theme: ThemeLike,
) {
	const parked = formatAlertSilence(details.silenceMs, details.thresholdMs);
	const jobs = details.jobIds.length === 1 ? "1 background job" : `${details.jobIds.length} background jobs`;

	return alertHeader(theme, name, agent, `parked ${parked}, waiting for ${jobs}`);
}

function streakAlertLine(details: Pick<StreakAlert, "name" | "agent" | "reason" | "tool" | "count">, theme: ThemeLike) {
	const sign = `${details.reason === "same-failure" ? "failing" : "repeated"} ${details.count}x: ${details.tool}`;

	return subagentHeader(theme, theme.fg("warning", "!"), details.name, details.agent, `needs attention: ${sign}`);
}

export function registerSubagentMessageRenderers(pi: ExtensionAPI, highlight: Highlight = highlightCode) {
	pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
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

	pi.registerMessageRenderer("subagent_ping", (message, options, theme) => {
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

	pi.registerMessageRenderer(ATTENTION_ALERT_MESSAGE_TYPE, (message, options, theme) => {
		const { details } = message;

		const silenceBox = (header: () => string[]) =>
			pendingBox(options, theme, () => [
				...header(),
				...expandableLines(untrustedText(getContentText(message.content)), options, theme, SILENCE_PREVIEW_LINES),
			]);

		if (Value.Check(IDLE_ALERT_DETAILS_SCHEMA, details)) {
			return silenceBox(() => idleAlertLines(details, theme, highlight));
		}

		if (Value.Check(PARKED_ALERT_DETAILS_SCHEMA, details)) {
			return silenceBox(() => [parkedAlertLine(details.name, details.agent, details, theme)]);
		}

		if (Value.Check(OWN_JOBS_ALERT_DETAILS_SCHEMA, details)) {
			return silenceBox(() => [parkedAlertLine("Your background jobs", undefined, details, theme)]);
		}

		if (!Value.Check(STREAK_ALERT_DETAILS_SCHEMA, details)) return undefined;

		return pendingBox(options, theme, () => [
			streakAlertLine(details, theme),
			...expandableLines(getContentText(message.content), options, theme, STREAK_PREVIEW_LINES),
		]);
	});
}
