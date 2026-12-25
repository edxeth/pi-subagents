import { buildAgentItems } from "./agent-items.ts";
import { buildCompletedItems } from "./completed-items.ts";
import type { ListTabId, OverlayContext, OverlayItem } from "./overlay-state.ts";
import { buildRunningItems } from "./running-items.ts";

export interface ListTab {
	label: string;
	emptyMessage: string[];
	previewRows: number;
	items(ctx: OverlayContext): OverlayItem[];
}

export const LIST_TABS: Record<ListTabId, ListTab> = {
	running: {
		label: "Running",
		emptyMessage: ["No agents running.", "Launch an agent and it will appear here with live activity."],
		previewRows: 3,
		items: buildRunningItems,
	},
	completed: {
		label: "Completed",
		emptyMessage: ["No completed agents yet.", "Finished, cancelled, and failed agents will appear here."],
		previewRows: 3,
		items: buildCompletedItems,
	},
	agents: {
		label: "Agents",
		emptyMessage: ["No agent definitions found.", "Add .md agent files in .pi/agents or ~/.pi/agent/agents."],
		previewRows: 4,
		items: buildAgentItems,
	},
};
