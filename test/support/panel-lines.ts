import { type PanelCollapse, panelCollapse } from "../../src/panel/panel-collapse.ts";
import { SubagentWidgetManager } from "../../src/panel/widget.ts";
import type { RunningSubagent } from "../../src/types.ts";

// WARNING: the span of the shipped manager follows the running map; a widget over a test's own list of agents keeps its own.
export function widgetOver(getAgents: () => Iterable<RunningSubagent>, collapse: PanelCollapse = panelCollapse) {
	return new SubagentWidgetManager(getAgents, collapse, { since: undefined });
}

export function panelLines(widget: SubagentWidgetManager, width = 120) {
	return widget.renderSubagentWidget(width, {
		fg: (_tone: string, text: string) => text,
		bold: (text: string) => text,
	}).lines;
}
