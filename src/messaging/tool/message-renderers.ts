import { agentTag } from "../../agents/agent-tag.ts";
import {
	type AgentToolResult,
	type ExtensionAPI,
	highlightCode,
	type KeybindingHints,
} from "@earendil-works/pi-coding-agent";
import { Box, mixColors, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { formatElapsed as formatElapsedDefault } from "../../text/elapsed-format.ts";
import { formatFinalContextUsage } from "../../observe/final-context-usage.ts";
import { formatAlertSilence } from "../../alerts/idle-alerts.ts";
import { envelopeBody } from "../message-envelope.ts";
import { untrustedText } from "../../observe/subagent-status-safe-display.ts";

type ThemeLike = Parameters<Parameters<ExtensionAPI["registerMessageRenderer"]>[1]>[2];

type RenderOptions = { expanded: boolean; outputPad?: number } & Pick<KeybindingHints, "keyHint">;

export function toolResultRenderOptions(options: { expanded: boolean }, context: Pick<KeybindingHints, "keyHint">) {
	return {
		expanded: options.expanded,
		keyHint: (keybinding, description) => context.keyHint(keybinding, description),
	} satisfies RenderOptions;
}

type BatchChildArgs = {
	name?: string;
	agent?: string;
	task?: string;
	title?: string;
};

const COMPLETION_DETAILS_SCHEMA = Type.Object({
	name: Type.Optional(Type.String()),
	agent: Type.Optional(Type.String()),
	status: Type.Optional(Type.String()),
	exitCode: Type.Optional(Type.Number()),
	elapsed: Type.Optional(Type.Number()),
	errorMessage: Type.Optional(Type.String()),
	summary: Type.Optional(Type.String()),
	sessionFile: Type.Optional(Type.String()),
	contextTokens: Type.Optional(Type.Number()),
	contextWindow: Type.Optional(Type.Number()),
});

type SubagentCompletionDetails = Static<typeof COMPLETION_DETAILS_SCHEMA>;

const BATCH_DETAILS_SCHEMA = Type.Object({ children: Type.Array(Type.Unknown()) });

const RESULT_KIND_SCHEMA = Type.Object({
	status: Type.Optional(Type.String()),
	children: Type.Optional(Type.Array(Type.Unknown())),
});

const PING_DETAILS_SCHEMA = Type.Object({
	name: Type.Optional(Type.String()),
	agent: Type.Optional(Type.String()),
	elapsed: Type.Optional(Type.Number()),
	sessionFile: Type.Optional(Type.String()),
	message: Type.Optional(Type.String()),
});

const ATTENTION_DETAILS_SCHEMA = Type.Object({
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

const MESSAGE_PREVIEW_LINES = 4;

const RECEIVED_MESSAGE_TINT = 0.22;

const MESSAGE_NOUNS = new Map([
	["note", "Message"],
	["request", "Request"],
	["question", "Question"],
	["interrupt", "Interrupt"],
	["background", "Background move"],
]);

type SubagentBatchArgs = {
	children?: BatchChildArgs[];
};

interface ToolResultKind {
	status: string | undefined;
	isBatch: boolean;
}

export function getToolResultKind(result: AgentToolResult<unknown>) {
	if (!Value.Check(RESULT_KIND_SCHEMA, result.details))
		return { status: undefined, isBatch: false } satisfies ToolResultKind;

	return { status: result.details.status, isBatch: result.details.children !== undefined } satisfies ToolResultKind;
}

function stripSessionRef(text: string) {
	return text.replace(/\n\nSub-agent context: .+ used at finish\.$/, "").replace(/\n\nSession: .+\nResume: .+$/, "");
}

function getContentText(content: string | unknown[]) {
	return Array.isArray(content) ? "" : content;
}

function appendSessionResumeFooter(
	lines: string[],
	options: RenderOptions,
	sessionFile: string | undefined,
	theme: ThemeLike,
) {
	if (!options.expanded || !sessionFile) return;

	lines.push("");
	lines.push(theme.fg("dim", `Session: ${sessionFile}`));
	lines.push(theme.fg("dim", `Resume:  pi --session ${sessionFile}`));
}

function formatContextUsageLine(details: SubagentCompletionDetails | undefined) {
	if (!details) return undefined;

	const formatted = formatFinalContextUsage({
		contextTokens: details.contextTokens,
		contextWindow: details.contextWindow,
	});

	return formatted ? formatted.trim() : undefined;
}

function firstTextContent(result: AgentToolResult<unknown>) {
	const first = result.content?.[0];

	return first?.type === "text" ? first.text : "";
}

function getChildArg(args: SubagentBatchArgs | undefined, index: number) {
	return Array.isArray(args?.children) ? args.children[index] : undefined;
}

function getChildAgent(child: SubagentCompletionDetails, args: SubagentBatchArgs | undefined, index: number) {
	return child.agent ?? getChildArg(args, index)?.agent;
}

function getChildName(child: SubagentCompletionDetails, args: SubagentBatchArgs | undefined, index: number) {
	return child.name ?? getChildArg(args, index)?.name ?? "subagent";
}

function extractSummary(rawContent: string, details: SubagentCompletionDetails | undefined, elapsed: string) {
	if (details?.summary !== undefined) return details.summary;
	const name = details?.name ?? "subagent";
	const exitCode = details?.exitCode ?? 0;

	return stripSessionRef(rawContent)
		.replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
		.replace(`Sub-agent "${name}" completed (exit code ${exitCode}).\n\n`, "")
		.replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
		.replace(`Sub-agent "${name}" failed after ${elapsed} (exit ${exitCode}).\n\n`, "")
		.replace(`Sub-agent "${name}" failed (status failed).\n\n`, "")
		.replace(`Sub-agent "${name}" was cancelled (status cancelled).\n\n`, "")
		.replace(`Sub-agent "${name}" failed after ${elapsed} (provider/agent error — auto-retry exhausted).\n\n`, "");
}

function appendExpandableLines(
	lines: string[],
	body: string,
	options: Pick<RenderOptions, "expanded" | "keyHint">,
	theme: ThemeLike,
	maxCollapsedLines = 10,
	color: "dim" | "toolOutput" = "dim",
) {
	if (!body) return;
	const bodyLines = body.split("\n");
	const visibleLines = options.expanded ? bodyLines : bodyLines.slice(0, maxCollapsedLines);

	for (const line of visibleLines) {
		lines.push(theme.fg(color, line));
	}

	const remaining = bodyLines.length - visibleLines.length;

	if (!options.expanded && remaining > 0) {
		lines.push(
			theme.fg("muted", `... (${remaining} more lines,`) +
				` ${options.keyHint("app.tools.expand", "to expand")}` +
				theme.fg("muted", ")"),
		);
	}
}

export function messageNoun(kind: string, replyTo: string | undefined) {
	if (kind !== "question" && replyTo) return "Reply";

	return MESSAGE_NOUNS.get(kind) ?? "Message";
}

export function formatMessageBody(
	body: string,
	options: Pick<RenderOptions, "expanded" | "keyHint">,
	theme: ThemeLike,
) {
	const lines: string[] = [];
	appendExpandableLines(lines, body, options, theme, MESSAGE_PREVIEW_LINES, "toolOutput");

	return lines;
}

function receivedMessageBackground(theme: ThemeLike) {
	const bg = mixColors(theme.colors.toolPendingBg, theme.colors.customMessageLabel, RECEIVED_MESSAGE_TINT);

	return (text: string) => theme.style(text, { bg });
}

export function formatTaskPreview(task: string | undefined, options: RenderOptions, theme: ThemeLike) {
	if (!task) return "";
	const lines: string[] = [];
	appendExpandableLines(lines, task, options, theme, 10, "toolOutput");

	return lines.length ? `\n${lines.join("\n")}` : "";
}

function formatSubagentCompletionHeader(
	details: SubagentCompletionDetails | undefined,
	theme: ThemeLike,
	formatElapsed: (elapsed: number) => string,
	fallbackName = "subagent",
	fallbackAgent?: string,
) {
	const name = details?.name ?? fallbackName;
	const errorMessage = details?.errorMessage;
	const exitCode = details?.exitCode ?? 0;
	const elapsed = details?.elapsed != null ? formatElapsed(details.elapsed) : "?";
	const agent = details?.agent ?? fallbackAgent;
	const agentLabel = agent ? theme.fg("dim", ` ${agentTag(agent)}`) : "";
	const failed = !!errorMessage || exitCode !== 0;

	const status =
		details?.status === "cancelled"
			? "cancelled"
			: errorMessage
				? "failed (provider/agent error)"
				: exitCode === 0
					? "completed"
					: `failed (exit ${exitCode})`;

	const icon = failed ? theme.fg("error", "✗") : theme.fg("success", "✓");

	return `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentLabel} ${theme.fg("dim", "—")} ${status} ${theme.fg("dim", `(${elapsed})`)}`;
}

export function formatSubagentCompletionLines(
	result: AgentToolResult<unknown>,
	options: RenderOptions,
	theme: ThemeLike,
	formatElapsed: (elapsed: number) => string = formatElapsedDefault,
) {
	const details = Value.Check(COMPLETION_DETAILS_SCHEMA, result.details) ? result.details : undefined;
	const rawContent = firstTextContent(result);
	const elapsed = details?.elapsed != null ? formatElapsed(details.elapsed) : "?";
	const lines = [formatSubagentCompletionHeader(details, theme, formatElapsed)];
	const summary = extractSummary(rawContent, details, elapsed);
	appendExpandableLines(lines, summary, options, theme);
	const contextUsage = formatContextUsageLine(details);

	if (contextUsage) {
		lines.push(theme.fg("dim", contextUsage));
	}

	appendSessionResumeFooter(lines, options, details?.sessionFile, theme);

	return lines;
}

export function formatSubagentBatchLines(
	result: AgentToolResult<unknown>,
	args: SubagentBatchArgs | undefined,
	options: RenderOptions,
	theme: ThemeLike,
	formatElapsed: (elapsed: number) => string = formatElapsedDefault,
) {
	const children = Value.Check(BATCH_DETAILS_SCHEMA, result.details) ? result.details.children : [];
	const lines: string[] = [];

	children.forEach((rawChild, index) => {
		const child: SubagentCompletionDetails = Value.Check(COMPLETION_DETAILS_SCHEMA, rawChild) ? rawChild : {};

		if (index > 0) lines.push("");
		const fallbackName = getChildName(child, args, index);
		const fallbackAgent = getChildAgent(child, args, index);
		lines.push(formatSubagentCompletionHeader(child, theme, formatElapsed, fallbackName, fallbackAgent));

		const summary = child.summary ?? "";
		appendExpandableLines(lines, summary, options, theme);

		const contextUsage = formatContextUsageLine(child);

		if (contextUsage) {
			lines.push(theme.fg("dim", contextUsage));
		}

		appendSessionResumeFooter(lines, options, child.sessionFile, theme);
	});

	return lines;
}

export function renderSubagentCompletionText(
	result: AgentToolResult<unknown>,
	options: RenderOptions,
	theme: ThemeLike,
	component?: Text,
	prefixBlankLine = false,
) {
	const text = component ?? new Text("", 0, 0);
	const rendered = formatSubagentCompletionLines(result, options, theme).join("\n");
	text.setText(prefixBlankLine ? `\n${rendered}` : rendered);

	return text;
}

const IDLE_CALL_SCHEMA = Type.Object({ command: Type.Optional(Type.String()), code: Type.Optional(Type.String()) });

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

function renderIdleAlert(
	details: Static<typeof IDLE_ALERT_DETAILS_SCHEMA>,
	body: string,
	options: RenderOptions,
	theme: ThemeLike,
	highlight: Highlight,
) {
	return createSubagentMessageBox(
		options,
		() => {
			const agentLabel = details.agent ? theme.fg("dim", ` ${agentTag(untrustedText(details.agent))}`) : "";
			const silence = formatAlertSilence(details.silenceMs, details.thresholdMs);
			const name = theme.fg("toolTitle", theme.bold(untrustedText(details.name)));
			const header = `${theme.fg("warning", "!")} ${name}${agentLabel} ${theme.fg("dim", "—")} no activity ${silence}`;
			const call = idleAlertCall(details.args);

			const code = call.language ? (highlight(call.line, call.language)[0] ?? call.line) : theme.fg("muted", call.line);

			const lines = [header, `${theme.fg("toolTitle", untrustedText(details.tool))}  ${code}`];

			appendExpandableLines(lines, untrustedText(body), options, theme, 0);

			return lines.join("\n");
		},
		(text) => theme.bg("toolPendingBg", text),
	);
}

function renderParkedAlert(
	details: Static<typeof PARKED_ALERT_DETAILS_SCHEMA> | Static<typeof OWN_JOBS_ALERT_DETAILS_SCHEMA>,
	body: string,
	options: RenderOptions,
	theme: ThemeLike,
) {
	return createSubagentMessageBox(
		options,
		() => {
			const agentLabel =
				details.reason === "parked" && details.agent
					? theme.fg("dim", ` ${agentTag(untrustedText(details.agent))}`)
					: "";

			const parked = formatAlertSilence(details.silenceMs, details.thresholdMs);
			const subject = details.reason === "parked" ? untrustedText(details.name) : "Your background jobs";
			const name = theme.fg("toolTitle", theme.bold(subject));
			const jobs = details.jobIds.length === 1 ? "1 background job" : `${details.jobIds.length} background jobs`;
			const header = `${theme.fg("warning", "!")} ${name}${agentLabel} ${theme.fg("dim", "—")} parked ${parked}, waiting for ${jobs}`;
			const lines = [header];

			appendExpandableLines(lines, untrustedText(body), options, theme, 0);

			return lines.join("\n");
		},
		(text) => theme.bg("toolPendingBg", text),
	);
}

export function createSubagentMessageBox(
	options: RenderOptions,
	formatContent: (width: number) => string,
	bgFn: (text: string) => string,
) {
	let cached: { width: number; lines: string[] } | undefined;

	return {
		invalidate() {
			cached = undefined;
		},
		render(width: number) {
			if (cached?.width === width) return cached.lines;

			const pad = options.outputPad ?? 1;
			const box = new Box(pad, 1, bgFn);
			box.addChild(new Text(formatContent(Math.max(1, width - 2 * pad)), 0, 0));
			const lines = ["", ...box.render(width)];
			cached = { width, lines };

			return lines;
		},
	};
}

type Highlight = (code: string, language: string) => string[];

export function registerSubagentMessageRenderers(
	pi: ExtensionAPI,
	formatElapsed: (elapsed: number) => string,
	highlight: Highlight = highlightCode,
) {
	pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
		const details = Value.Check(COMPLETION_DETAILS_SCHEMA, message.details) ? message.details : undefined;

		if (!details) return undefined;

		return createSubagentMessageBox(
			options,
			() => {
				const result = {
					content: [
						{
							type: "text" as const,
							text: getContentText(message.content),
						},
					],
					details,
				};

				return formatSubagentCompletionLines(result, options, theme, formatElapsed).join("\n");
			},
			(text) => theme.bg(details.errorMessage || (details.exitCode ?? 0) !== 0 ? "toolErrorBg" : "toolSuccessBg", text),
		);
	});

	pi.registerMessageRenderer("subagent_message", (message, options, theme) => {
		const details = Value.Check(INCOMING_MESSAGE_DETAILS_SCHEMA, message.details) ? message.details : undefined;

		if (!details) return undefined;

		return createSubagentMessageBox(
			options,
			() => {
				const agentLabel = details.from.agent ? theme.fg("dim", ` ${agentTag(details.from.agent)}`) : "";
				const title = `${messageNoun(details.kind, details.replyTo)} received from`;
				const header = `${RECEIVED_MESSAGE_ICON} ${theme.fg("toolTitle", theme.bold(title))} ${theme.fg("accent", theme.bold(details.from.name))}${agentLabel}`;
				const content = getContentText(message.content);
				const { letterId, relation, from, replyTo } = details;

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

		return createSubagentMessageBox(
			options,
			() => {
				const name = details.name ?? "subagent";
				const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
				const agentLabel = details.agent ? theme.fg("dim", ` ${agentTag(details.agent)}`) : "";
				const header = `${theme.fg("accent", "?")} ${theme.fg("toolTitle", theme.bold(name))}${agentLabel} ${theme.fg("dim", "—")} needs help ${theme.fg("dim", `(${elapsed})`)}`;
				const rawMessage = details.message ?? getContentText(message.content);
				const body = stripSessionRef(rawMessage);
				const contentLines = [header];

				appendExpandableLines(contentLines, body, options, theme, 4);

				appendSessionResumeFooter(contentLines, options, details.sessionFile, theme);

				return contentLines.join("\n");
			},
			(text) => theme.bg("toolPendingBg", text),
		);
	});

	pi.registerMessageRenderer("subagent_attention", (message, options, theme) => {
		if (Value.Check(IDLE_ALERT_DETAILS_SCHEMA, message.details)) {
			return renderIdleAlert(message.details, getContentText(message.content), options, theme, highlight);
		}

		if (
			Value.Check(PARKED_ALERT_DETAILS_SCHEMA, message.details) ||
			Value.Check(OWN_JOBS_ALERT_DETAILS_SCHEMA, message.details)
		) {
			return renderParkedAlert(message.details, getContentText(message.content), options, theme);
		}

		const details = Value.Check(ATTENTION_DETAILS_SCHEMA, message.details) ? message.details : undefined;

		if (!details) return undefined;

		return createSubagentMessageBox(
			options,
			() => {
				const agentLabel = details.agent ? theme.fg("dim", ` ${agentTag(details.agent)}`) : "";
				const sign = `${details.reason === "same-failure" ? "failing" : "repeated"} ${details.count}x: ${details.tool}`;
				const header = `${theme.fg("warning", "!")} ${theme.fg("toolTitle", theme.bold(details.name))}${agentLabel} ${theme.fg("dim", "—")} needs attention: ${sign}`;
				const contentLines = [header];

				appendExpandableLines(contentLines, getContentText(message.content), options, theme, 1);

				return contentLines.join("\n");
			},
			(text) => theme.bg("toolPendingBg", text),
		);
	});
}
