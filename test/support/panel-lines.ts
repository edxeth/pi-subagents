import type { SubagentWidgetManager } from "../../src/panel/widget.ts";

export function panelLines(widget: SubagentWidgetManager, width = 120) {
	return widget.renderSubagentWidget(
		{ terminal: { columns: width } },
		{
			fg: (_tone: string, text: string) => text,
			bold: (text: string) => text,
		},
	).lines;
}
