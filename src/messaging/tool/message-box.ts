import type { ExtensionAPI, KeybindingHints } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text } from "@earendil-works/pi-tui";
import { agentTag } from "../../agents/agent-tag.ts";

export type ThemeLike = Parameters<Parameters<ExtensionAPI["registerMessageRenderer"]>[1]>[2];

export type RenderOptions = { expanded: boolean; outputPad?: number } & Pick<KeybindingHints, "keyHint">;

const MESSAGE_PREVIEW_LINES = 4;

export function reuseText(lastComponent: Component | undefined) {
	return lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
}

export function subagentHeader(theme: ThemeLike, icon: string, name: string, agent: string | undefined, what: string) {
	const agentLabel = agent ? theme.fg("dim", ` ${agentTag(agent)}`) : "";

	return `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentLabel} ${theme.fg("dim", "—")} ${what}`;
}

export function expandableLines(
	body: string,
	options: RenderOptions,
	theme: ThemeLike,
	collapsedLines: number,
	color: "dim" | "toolOutput" = "dim",
) {
	if (!body) return [];
	const bodyLines = body.split("\n");
	const visibleLines = options.expanded ? bodyLines : bodyLines.slice(0, collapsedLines);
	const lines = visibleLines.map((line) => theme.fg(color, line));
	const remaining = bodyLines.length - visibleLines.length;

	if (remaining > 0) {
		lines.push(
			theme.fg("muted", `... (${remaining} more lines,`) +
				` ${options.keyHint("app.tools.expand", "to expand")}` +
				theme.fg("muted", ")"),
		);
	}

	return lines;
}

export function formatMessageBody(body: string, options: RenderOptions, theme: ThemeLike) {
	return expandableLines(body, options, theme, MESSAGE_PREVIEW_LINES, "toolOutput");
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

export function getContentText(content: string | unknown[]) {
	return Array.isArray(content) ? "" : content;
}

export function pendingBox(options: RenderOptions, theme: ThemeLike, draw: () => string[]) {
	return createSubagentMessageBox(
		options,
		() => draw().join("\n"),
		(text) => theme.bg("toolPendingBg", text),
	);
}
