import { visibleWidth } from "@earendil-works/pi-tui";
import type { TabId, Theme } from "./overlay-state.ts";
import { fitLine } from "../text/overlay-rows.ts";

export interface TabDef {
	id: TabId;
	label: string;
	shorterLabels?: string[];
}

export interface FooterHint {
	key: string;
	action: string;
}

export function renderHeader(activeTab: TabId, tabs: TabDef[], theme: Theme, width: number) {
	const lines: string[] = [];

	lines.push(theme.fg("accent", "─".repeat(width)));

	lines.push(fitLine(` ${theme.bold(theme.fg("accent", "Subagents"))}`, width));
	lines.push(" ".repeat(width));
	lines.push(renderTabBar(activeTab, tabs, theme, width));
	lines.push(" ".repeat(width));

	return lines;
}

export function renderFooter(hints: FooterHint[], theme: Theme, width: number) {
	const lines: string[] = [];
	lines.push(" ".repeat(width));

	lines.push(...wrapFooterHints(hints, theme, width));
	lines.push(theme.fg("accent", "─".repeat(width)));

	return lines;
}

function renderTabBar(activeTab: TabId, tabs: TabDef[], theme: Theme, width: number) {
	const rendered = tabs.map((tab) => {
		const text = ` ${tab.label} `;

		if (tab.id === activeTab) {
			return theme.bg("selectedBg", theme.fg("text", text));
		}

		return theme.fg("muted", text);
	});

	const separator = " ";
	const activeIndex = tabs.findIndex((tab) => tab.id === activeTab);
	const leftArrow = activeIndex > 0 ? theme.fg("dim", "←  ") : "   ";
	const rightArrow = activeIndex >= 0 && activeIndex < tabs.length - 1 ? theme.fg("dim", "  →") : "";
	const tabContent = rendered.join(separator);

	const fullBar = `${leftArrow}${tabContent}${rightArrow}`;

	if (visibleWidth(fullBar) <= width) return fitLine(fullBar, width);

	const active = tabs[activeIndex];

	if (!active) return fitLine("", width);

	const compactLeft = activeIndex > 0 ? theme.fg("dim", "← ") : "  ";
	const compactRight = activeIndex >= 0 && activeIndex < tabs.length - 1 ? theme.fg("dim", " →") : "";
	const availableLabelWidth = Math.max(1, width - visibleWidth(compactLeft) - visibleWidth(compactRight) - 2);
	const label = fittingTabLabel(active, availableLabelWidth);
	const selected = theme.bg("selectedBg", theme.fg("text", ` ${label} `));

	return fitLine(`${compactLeft}${selected}${compactRight}`, width);
}

function wrapFooterHints(hints: FooterHint[], theme: Theme, width: number) {
	const separator = theme.fg("muted", "  ·  ");

	const renderedHints = hints.map((hint) => ({
		plain: `${hint.key} ${hint.action}`,
		rendered: `${theme.fg("accent", hint.key)} ${theme.fg("dim", hint.action)}`,
	}));

	const rows: string[] = [];
	let row = "";
	let rowWidth = 0;

	for (const hint of renderedHints) {
		const hintWidth = visibleWidth(hint.plain);
		const separatorWidth = row ? visibleWidth("  ·  ") : 0;

		if (row && 1 + rowWidth + separatorWidth + hintWidth > width) {
			rows.push(fitLine(` ${row}`, width));
			row = hint.rendered;
			rowWidth = hintWidth;
			continue;
		}

		row = row ? `${row}${separator}${hint.rendered}` : hint.rendered;
		rowWidth += separatorWidth + hintWidth;
	}

	if (row) rows.push(fitLine(` ${row}`, width));

	return rows;
}

function fittingTabLabel({ label, shorterLabels = [] }: TabDef, width: number) {
	return [label, ...shorterLabels].find((candidate) => candidate.length <= width) ?? label.slice(0, width);
}
