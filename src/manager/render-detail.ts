import { visibleWidth } from "@earendil-works/pi-tui";
import type { DetailSection } from "./detail-section.ts";
import type { OverlayItem, Theme } from "./overlay-state.ts";
import { renderScrolledRows, wrapPlainText } from "../text/overlay-rows.ts";

function contentWidth(width: number) {
	return Math.max(20, width - 2);
}

export function renderDetail(item: OverlayItem, scroll: number, theme: Theme, width: number, maxHeight: number) {
	const rowWidth = contentWidth(width);

	return renderScrolledRows(buildDetailContent(item, theme, rowWidth), scroll, theme, rowWidth, maxHeight);
}

export function getMaxScroll(item: OverlayItem, theme: Theme, width: number, maxHeight: number) {
	return Math.max(0, buildDetailContent(item, theme, contentWidth(width)).length - maxHeight);
}

function buildDetailContent(item: OverlayItem, theme: Theme, width: number) {
	const lines: string[] = [];
	lines.push(` ${theme.fg("accent", "▸")} ${theme.bold(theme.fg("accent", item.name))}`);

	if (item.agent && item.agent !== item.name) lines.push(`   ${theme.fg("muted", item.agent)}`);

	if (item.status) lines.push(`   ${theme.fg(item.iconColor, item.status)}`);
	lines.push("");

	for (const section of item.detailSections) {
		const rendered = renderSection(section, theme, width);

		if (rendered.length === 0) continue;

		if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
		lines.push(...rendered);
	}

	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

	return lines;
}

function renderSection(section: DetailSection, theme: Theme, width: number) {
	const fields = section.fields.filter((field) => field.value || field.label);

	if (fields.length === 0) return [];

	const lines: string[] = [];
	lines.push(renderSectionTitle(section.title, theme, width));

	const maxLabelWidth = Math.min(
		20,
		Math.max(0, ...fields.filter((field) => field.label).map((field) => visibleWidth(field.label))),
	);

	const valueWidth = Math.max(10, width - maxLabelWidth - 6);

	for (const field of fields) {
		lines.push(...renderField(field, maxLabelWidth, valueWidth, theme));
	}

	return lines;
}

function renderSectionTitle(title: string, theme: Theme, width: number) {
	const label = ` ${title} `;
	const side = Math.max(2, Math.floor((width - visibleWidth(label)) / 2));

	return theme.fg("accent", `${"─".repeat(side)}${label}${"─".repeat(side)}`);
}

function renderField(field: DetailSection["fields"][number], labelWidth: number, valueWidth: number, theme: Theme) {
	if (!field.label) {
		return wrapPlainText(field.value, labelWidth + valueWidth + 2, Number.MAX_SAFE_INTEGER).map(
			(line) => `   ${theme.fg("muted", line)}`,
		);
	}

	const label = field.label.padEnd(labelWidth);
	const value = field.value || "—";
	const wrapped = wrapPlainText(value, valueWidth, Number.MAX_SAFE_INTEGER);

	if (wrapped.length === 0) return [`   ${theme.fg("dim", label)}  ${theme.fg("text", "—")}`];

	return wrapped.map((line, index) => {
		const renderedLabel = index === 0 ? label : "".padEnd(labelWidth);

		return `   ${theme.fg("dim", renderedLabel)}  ${theme.fg("text", line)}`;
	});
}
