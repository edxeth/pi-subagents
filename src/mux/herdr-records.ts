import {
	booleanField,
	type CliJson,
	type CliJsonObject,
	isCliJsonObject,
	numberField,
	stringField,
} from "./cli-json.ts";

export type HerdrServerStatus = {
	status?: string;
	running: boolean;
	compatible: boolean;
	protocol?: number;
	version?: string;
	capabilities?: CliJsonObject;
};

export type HerdrPane = {
	paneId: string;
	tabId?: string;
	workspaceId?: string;
	terminalId?: string;
	cwd?: string;
	foregroundCwd?: string;
	focused?: boolean;
};

export type HerdrPaneRect = {
	paneId: string;
	x: number;
	y: number;
	width: number;
	height: number;
	focused?: boolean;
};

export type HerdrPaneLayout = {
	area: Omit<HerdrPaneRect, "paneId" | "focused">;
	panes: HerdrPaneRect[];
	tabId?: string;
	workspaceId?: string;
};

export type HerdrTab = {
	tabId: string;
	workspaceId?: string;
	label?: string;
	focused?: boolean;
	paneCount?: number;
};

export type HerdrWorkspace = {
	workspaceId: string;
	activeTabId?: string;
	label?: string;
	focused?: boolean;
	tabCount?: number;
	paneCount?: number;
};

export type HerdrCreatedTabSurface = {
	tab: HerdrTab;
	pane: HerdrPane;
};

export function parsePane(value: CliJson | undefined, operation: string): HerdrPane {
	if (!isCliJsonObject(value)) {
		throw new Error(`Herdr ${operation} returned malformed pane record`);
	}

	const paneId = stringField(value, "pane_id");

	if (!paneId) {
		throw new Error(`Herdr ${operation} returned pane without pane_id`);
	}

	return {
		paneId,
		tabId: stringField(value, "tab_id"),
		workspaceId: stringField(value, "workspace_id"),
		terminalId: stringField(value, "terminal_id"),
		cwd: stringField(value, "cwd"),
		foregroundCwd: stringField(value, "foreground_cwd"),
		focused: booleanField(value, "focused"),
	};
}

export function parsePaneLayout(value: CliJson | undefined, operation: string): HerdrPaneLayout {
	if (!isCliJsonObject(value) || !isCliJsonObject(value.area) || !Array.isArray(value.panes)) {
		throw new Error(`Herdr ${operation} returned malformed pane layout`);
	}

	const rect = (record: CliJsonObject, context: string) => {
		const x = numberField(record, "x");
		const y = numberField(record, "y");
		const width = numberField(record, "width");
		const height = numberField(record, "height");

		if (x === undefined || y === undefined || width === undefined || height === undefined) {
			throw new Error(`Herdr ${operation} returned malformed ${context} rectangle`);
		}

		return { x, y, width, height };
	};

	return {
		area: rect(value.area, "layout"),
		panes: value.panes.map((pane) => {
			if (!isCliJsonObject(pane) || !isCliJsonObject(pane.rect)) {
				throw new Error(`Herdr ${operation} returned malformed pane layout record`);
			}

			const paneId = stringField(pane, "pane_id");

			if (!paneId) throw new Error(`Herdr ${operation} returned layout pane without pane_id`);

			return {
				paneId,
				...rect(pane.rect, "pane"),
				focused: booleanField(pane, "focused"),
			};
		}),
		tabId: stringField(value, "tab_id"),
		workspaceId: stringField(value, "workspace_id"),
	};
}

export function parseTab(value: CliJson | undefined, operation: string): HerdrTab {
	if (!isCliJsonObject(value)) {
		throw new Error(`Herdr ${operation} returned malformed tab record`);
	}

	const tabId = stringField(value, "tab_id");

	if (!tabId) {
		throw new Error(`Herdr ${operation} returned tab without tab_id`);
	}

	return {
		tabId,
		workspaceId: stringField(value, "workspace_id"),
		label: stringField(value, "label"),
		focused: booleanField(value, "focused"),
		paneCount: numberField(value, "pane_count"),
	};
}

export function parseWorkspace(value: CliJson | undefined, operation: string): HerdrWorkspace {
	if (!isCliJsonObject(value)) {
		throw new Error(`Herdr ${operation} returned malformed workspace record`);
	}

	const workspaceId = stringField(value, "workspace_id");

	if (!workspaceId) {
		throw new Error(`Herdr ${operation} returned workspace without workspace_id`);
	}

	return {
		workspaceId,
		activeTabId: stringField(value, "active_tab_id"),
		label: stringField(value, "label"),
		focused: booleanField(value, "focused"),
		tabCount: numberField(value, "tab_count"),
		paneCount: numberField(value, "pane_count"),
	};
}
