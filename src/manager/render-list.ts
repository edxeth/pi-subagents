import { agentTag } from "../agents/agent-tag.ts";
import { fitWithTail } from "../text/cell-fit.ts";
import type { ListTab } from "./list-tabs.ts";
import type { OverlayItem, Theme } from "./overlay-state.ts";
import { fitLine, renderHighlightedLine, renderScrolledRows, wrapPlainText } from "../text/overlay-rows.ts";

const PREVIEW_INDENT = "    ";

export interface ItemList {
	tab: ListTab;
	items: OverlayItem[];
	selectedIndex: number;
	scroll: number;
}

export function renderList(list: ItemList, theme: Theme, width: number, maxHeight: number) {
	const rowWidth = itemWidth(width);

	const rows =
		list.items.length === 0
			? renderEmptyState(list.tab, theme, rowWidth)
			: list.items.flatMap((item, i) => renderItem(item, i === list.selectedIndex, list.tab, theme, rowWidth));

	return renderScrolledRows(rows, list.scroll, theme, rowWidth, maxHeight);
}

export function scrollToSelection({ tab, items, selectedIndex, scroll }: ItemList, width: number, height: number) {
	const rowCount = (item: OverlayItem) => itemRowCount(item, tab, width);
	const start = items.slice(0, selectedIndex).reduce((rows, item) => rows + rowCount(item), 0);
	const selected = items[selectedIndex];
	const end = start + (selected ? rowCount(selected) : 1);

	if (start < scroll) return start;

	return end > scroll + height ? Math.max(0, end - height) : scroll;
}

// WARNING: renderScrolledRows cuts every row to this width; an item drawn or counted wider loses its end or scrolls the selection off.
function itemWidth(listWidth: number) {
	return Math.max(1, listWidth - 2);
}

function previewLines(item: OverlayItem, tab: ListTab, drawnWidth: number) {
	const room = Math.max(1, drawnWidth - PREVIEW_INDENT.length);
	const lines = wrapPlainText(item.activity, Math.max(1, room - 2), tab.previewRows);
	const last = lines.at(-1);

	if (item.activityElapsed === undefined || last === undefined) return lines;

	return [...lines.slice(0, -1), fitWithTail(last, ` · ${item.activityElapsed}`, room)];
}

function itemRowCount(item: OverlayItem, tab: ListTab, width: number) {
	const statsRows = item.stats.length > 0 ? 1 : 0;

	return 1 + statsRows + previewLines(item, tab, itemWidth(width)).length;
}

function renderEmptyState(tab: ListTab, theme: Theme, width: number) {
	return tab.emptyMessage.map((line, index) => fitLine(`  ${theme.fg(index === 0 ? "text" : "muted", line)}`, width));
}

function renderItem(item: OverlayItem, isSelected: boolean, tab: ListTab, theme: Theme, width: number) {
	const pointer = isSelected ? theme.fg("accent", "▸") : " ";
	const icon = theme.fg(item.iconColor, item.icon);
	const badge = item.agent ? theme.fg("muted", ` ${agentTag(item.agent)}`) : "";
	const model = item.modelRef ? theme.fg("dim", ` · ${item.modelRef}`) : "";
	const status = item.status ? ` ${theme.fg(item.iconColor, item.status)}` : "";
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
