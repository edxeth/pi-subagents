import { agentTag } from "../../agents/agent-tag.ts";
import { fitWithTail } from "../../runtime/cell-fit.ts";
import { fitLine, renderHighlightedLine, renderScrollbar, wrapPlainText } from "./render-helpers.ts";
import type { OverlayItem, OverlayState, TabId, Theme } from "./render-types.ts";

const PREVIEW_INDENT = "    ";

const EMPTY_MESSAGES: Record<TabId, string[]> = {
	running: ["No agents running.", "Launch an agent and it will appear here with live activity."],
	completed: ["No completed agents yet.", "Finished, cancelled, and failed agents will appear here."],
	agents: ["No agent definitions found.", "Add .md agent files in .pi/agents or ~/.pi/agent/agents."],
	orchestrator: ["Orchestrator controls are unavailable.", "Return to the parent session to change orchestration."],
};

export function renderList(state: OverlayState, theme: Theme, width: number, maxHeight: number, scroll: number) {
	if (state.loading) return withScrollbar([` ${theme.fg("muted", "Loading…")}`], theme, width, maxHeight, 0);

	if (state.items.length === 0)
		return withScrollbar(renderEmptyState(state.activeTab, theme, width - 2), theme, width, maxHeight, 0);

	const rows: string[] = [];

	for (let i = 0; i < state.items.length; i++) {
		rows.push(...renderItem(state.items[i], i === state.selectedIndex, state.activeTab, theme, itemWidth(width)));
	}

	return withScrollbar(rows, theme, width, maxHeight, scroll);
}

// WARNING: withScrollbar cuts every row to this width; an item drawn or counted wider loses its end or scrolls the selection off.
function itemWidth(listWidth: number) {
	return Math.max(1, listWidth - 2);
}

function previewLines(item: OverlayItem, tab: TabId, drawnWidth: number) {
	const room = Math.max(1, drawnWidth - PREVIEW_INDENT.length);
	const lines = wrapPlainText(item.activity, Math.max(1, room - 2), tab === "agents" ? 4 : 3);
	const last = lines.at(-1);

	if (item.activityElapsed === undefined || last === undefined) return lines;

	return [...lines.slice(0, -1), fitWithTail(last, ` · ${item.activityElapsed}`, room)];
}

export function getItemRowCount(item: OverlayItem, tab: TabId, width: number) {
	const statsRows = item.stats.length > 0 ? 1 : 0;

	return 1 + statsRows + previewLines(item, tab, itemWidth(width)).length;
}

function withScrollbar(rows: string[], theme: Theme, width: number, maxHeight: number, scroll: number) {
	const height = Math.max(1, maxHeight);
	const contentWidth = Math.max(1, width - 2);
	const clampedScroll = Math.max(0, Math.min(scroll, Math.max(0, rows.length - height)));
	const visible = rows.slice(clampedScroll, clampedScroll + height);

	while (visible.length < Math.min(height, rows.length || height)) visible.push("");

	return visible.map((row, index) => {
		const content = fitLine(row, contentWidth);
		const gutter = renderScrollbar(index, height, rows.length, clampedScroll, theme);

		return fitLine(`${content} ${gutter}`, width);
	});
}

function renderEmptyState(tab: TabId, theme: Theme, width: number) {
	return EMPTY_MESSAGES[tab].map((line, index) => {
		return fitLine(`  ${theme.fg(index === 0 ? "text" : "muted", line)}`, width);
	});
}

function renderItem(item: OverlayItem, isSelected: boolean, tab: TabId, theme: Theme, width: number) {
	const pointer = isSelected ? theme.fg("accent", "▸") : " ";
	const icon = theme.fg(item.iconColor, item.icon);
	const badge = item.agent ? theme.fg("muted", ` ${agentTag(item.agent)}`) : "";
	const model = item.modelRef ? theme.fg("dim", ` · ${item.modelRef}`) : "";
	const status = item.status ? ` ${theme.fg(item.statusColor ?? "dim", item.status)}` : "";
	const rows = [`${pointer} ${icon} ${theme.bold(item.name)}${badge}${model}${status}`];

	const meta = item.stats.join(" · ");

	if (meta) rows.push(`    ${theme.fg("dim", meta)}`);

	for (const preview of previewLines(item, tab, width)) {
		rows.push(`${PREVIEW_INDENT}${theme.fg("muted", preview)}`);
	}

	const rendered = rows.map((row) => fitLine(row, width));

	if (!isSelected) return rendered;

	return rendered.map((row) => renderHighlightedLine(row, width, theme));
}
