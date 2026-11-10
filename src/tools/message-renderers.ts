import type { AgentToolResult, ExtensionAPI, KeybindingHints } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { formatElapsed as formatElapsedDefault } from "../runtime/elapsed-format.ts";
import { formatFinalContextUsage } from "../runtime/final-context-usage.ts";

type ThemeLike = Parameters<Parameters<ExtensionAPI["registerMessageRenderer"]>[1]>[2];

/** Pi's render options and contexts carry the host's keybinding formatter; an imported one may not see them. */
type RenderOptions = { expanded: boolean; outputPad?: number } & Pick<KeybindingHints, "keyHint">;

/** A tool result's render options with the host's keybinding formatter from its tool render context. */
export function toolResultRenderOptions(
	options: { expanded: boolean },
	context: Pick<KeybindingHints, "keyHint">,
): RenderOptions {
	return { expanded: options.expanded, keyHint: (keybinding, description) => context.keyHint(keybinding, description) };
}

type BatchChildArgs = {
	name?: string;
	agent?: string;
	task?: string;
	title?: string;
};

/**
 * The completion fields the renderers read. Tool results and persisted custom
 * messages arrive as untyped wire values, so each is checked against this
 * projection before use. Extra properties are allowed and ignored.
 */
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

/** A batch result: `children` stays unchecked here because each child is checked on its own. */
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

/** The needs-attention alert fields the renderer reads (see `AttentionAlertDetails`). */
const ATTENTION_DETAILS_SCHEMA = Type.Object({
	name: Type.String(),
	agent: Type.Optional(Type.String()),
	reason: Type.Union([Type.Literal("same-result"), Type.Literal("same-failure")]),
	tool: Type.String(),
	count: Type.Number(),
});

/** A delivered tree message (ADR 0006); the receiver's runtime writes these details. */
const INCOMING_MESSAGE_DETAILS_SCHEMA = Type.Object({
	kind: Type.String(),
	from: Type.Object({ name: Type.String(), agent: Type.String() }),
});

type SubagentBatchArgs = {
	children?: BatchChildArgs[];
};

export interface ToolResultKind {
	/** The `status` the result's details carry, if any. */
	status: string | undefined;
	/** True when the details carry a `children` array, which marks a batch result. */
	isBatch: boolean;
}

/** What a tool result's details say about its kind; details of any other shape read as empty. */
export function getToolResultKind(result: AgentToolResult<unknown>): ToolResultKind {
	if (!Value.Check(RESULT_KIND_SCHEMA, result.details)) return { status: undefined, isBatch: false };

	return { status: result.details.status, isBatch: result.details.children !== undefined };
}

function stripSessionRef(text: string): string {
	return text.replace(/\n\nSub-agent context: .+ used at finish\.$/, "").replace(/\n\nSession: .+\nResume: .+$/, "");
}

/** Model-facing text of a custom message; block-array content carries none. */
function getContentText(content: string | unknown[]): string {
	return Array.isArray(content) ? "" : content;
}

/**
 * Expanded views end with the child's session reference so the operator can
 * resume it. Collapsed views omit it to keep the box compact.
 */
function appendSessionResumeFooter(
	lines: string[],
	options: RenderOptions,
	sessionFile: string | undefined,
	theme: ThemeLike,
): void {
	if (!options.expanded || !sessionFile) return;

	lines.push("");
	lines.push(theme.fg("dim", `Session: ${sessionFile}`));
	lines.push(theme.fg("dim", `Resume:  pi --session ${sessionFile}`));
}

/**
 * Render the final context-usage line for the TUI from structured details.
 *
 * The delivered message content already carries this line for the model, but
 * `stripSessionRef` intentionally removes it from the rendered summary (the
 * human-facing box shows a compact view). Re-add it from the structured
 * `contextTokens`/`contextWindow` details so the operator can see how much of
 * the child's context window was consumed, matching what the parent model was
 * told.
 */
function formatContextUsageLine(details: SubagentCompletionDetails | undefined): string | undefined {
	if (!details) return undefined;

	const formatted = formatFinalContextUsage({
		contextTokens: details.contextTokens,
		contextWindow: details.contextWindow,
	});

	return formatted ? formatted.trim() : undefined;
}

function firstTextContent(result: AgentToolResult<unknown>): string {
	const first = result.content?.[0];

	return first?.type === "text" ? first.text : "";
}

function getChildArg(args: SubagentBatchArgs | undefined, index: number): BatchChildArgs | undefined {
	return Array.isArray(args?.children) ? args.children[index] : undefined;
}

function getChildAgent(
	child: SubagentCompletionDetails,
	args: SubagentBatchArgs | undefined,
	index: number,
): string | undefined {
	return child.agent ?? getChildArg(args, index)?.agent;
}

function getChildName(child: SubagentCompletionDetails, args: SubagentBatchArgs | undefined, index: number): string {
	return child.name ?? getChildArg(args, index)?.name ?? "subagent";
}

function extractSummary(rawContent: string, details: SubagentCompletionDetails | undefined, elapsed: string): string {
	if (details?.summary !== undefined) return details.summary;
	const name = details?.name ?? "subagent";
	const exitCode = details?.exitCode ?? 0;

	return stripSessionRef(rawContent)
		.replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
		.replace(`Sub-agent "${name}" completed (exit code ${exitCode}).\n\n`, "")
		.replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
		.replace(`Sub-agent "${name}" failed (status failed).\n\n`, "")
		.replace(`Sub-agent "${name}" was cancelled (status cancelled).\n\n`, "")
		.replace(`Sub-agent "${name}" failed after ${elapsed} (provider/agent error — auto-retry exhausted).\n\n`, "");
}

function appendExpandableLines(
	lines: string[],
	body: string,
	options: RenderOptions,
	theme: ThemeLike,
	maxCollapsedLines = 10,
	color: "dim" | "toolOutput" = "dim",
): void {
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

export function formatTaskPreview(task: string | undefined, options: RenderOptions, theme: ThemeLike): string {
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
): string {
	const name = details?.name ?? fallbackName;
	const errorMessage = details?.errorMessage;
	const exitCode = details?.exitCode ?? 0;
	const elapsed = details?.elapsed != null ? formatElapsed(details.elapsed) : "?";
	const agent = details?.agent ?? fallbackAgent;
	const agentTag = agent ? theme.fg("dim", ` (${agent})`) : "";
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

	return `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "—")} ${status} ${theme.fg("dim", `(${elapsed})`)}`;
}

export function formatSubagentCompletionLines(
	result: AgentToolResult<unknown>,
	options: RenderOptions,
	theme: ThemeLike,
	formatElapsed: (elapsed: number) => string = formatElapsedDefault,
): string[] {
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
): string[] {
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
): Text {
	const text = component ?? new Text("", 0, 0);
	const rendered = formatSubagentCompletionLines(result, options, theme).join("\n");
	text.setText(prefixBlankLine ? `\n${rendered}` : rendered);

	return text;
}

function createSubagentMessageBox(options: RenderOptions, formatContent: () => string, bgFn: (text: string) => string) {
	let cached: { width: number; lines: string[] } | undefined;

	return {
		invalidate() {
			// Rebuild themed strings as well as layout. Pi recreates this component
			// on expansion/padding changes; other state changes require invalidation.
			cached = undefined;
		},
		render(width: number): string[] {
			if (cached?.width === width) return cached.lines;

			// Retain only the current output, not Box/Text's intermediate layout buffers.
			const box = new Box(options.outputPad ?? 1, 1, bgFn);
			box.addChild(new Text(formatContent(), 0, 0));
			const lines = ["", ...box.render(width)];
			cached = { width, lines };

			return lines;
		},
	};
}

export function registerSubagentMessageRenderers(pi: ExtensionAPI, formatElapsed: (elapsed: number) => string): void {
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
				const agentTag = details.from.agent ? theme.fg("dim", ` (${details.from.agent})`) : "";
				const header = `${theme.fg("accent", "✉")} ${theme.fg("toolTitle", theme.bold(details.from.name))}${agentTag} ${theme.fg("dim", `· ${details.kind}`)}`;
				const contentLines = [header];

				appendExpandableLines(contentLines, getContentText(message.content), options, theme, 4);

				return contentLines.join("\n");
			},
			(text) => theme.bg("toolPendingBg", text),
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
				const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
				const header = `${theme.fg("accent", "?")} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "—")} needs help ${theme.fg("dim", `(${elapsed})`)}`;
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
		const details = Value.Check(ATTENTION_DETAILS_SCHEMA, message.details) ? message.details : undefined;

		if (!details) return undefined;

		return createSubagentMessageBox(
			options,
			() => {
				const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
				const sign = `${details.reason === "same-failure" ? "failing" : "repeated"} ${details.count}x: ${details.tool}`;
				const header = `${theme.fg("warning", "!")} ${theme.fg("toolTitle", theme.bold(details.name))}${agentTag} ${theme.fg("dim", "—")} needs attention: ${sign}`;
				const contentLines = [header];

				appendExpandableLines(contentLines, getContentText(message.content), options, theme, 1);

				return contentLines.join("\n");
			},
			(text) => theme.bg("toolPendingBg", text),
		);
	});
}
