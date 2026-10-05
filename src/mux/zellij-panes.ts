import {
	booleanField,
	type CliJsonObject,
	isCliJsonObject,
	numberField,
	parseCliJson,
	stringField,
} from "./cli-json.ts";

export interface ZellijPaneSnapshot {
	id: number;
	is_plugin?: boolean;
	is_floating?: boolean;
	is_selectable?: boolean;
	exited?: boolean;
	pane_rows?: number;
	pane_columns?: number;
	tab_id?: number;
	tab_position?: number;
	is_focused?: boolean;
	terminal_command?: string;
	pane_command?: string;
	title?: string;
}

/** A field of the wrong type is absent. The caller skips records without a numeric `id`. */
function decodeZellijPane(record: CliJsonObject): ZellijPaneSnapshot | undefined {
	const id = numberField(record, "id");

	if (id === undefined) return undefined;

	return {
		id,
		is_plugin: booleanField(record, "is_plugin"),
		is_floating: booleanField(record, "is_floating"),
		is_selectable: booleanField(record, "is_selectable"),
		exited: booleanField(record, "exited"),
		pane_rows: numberField(record, "pane_rows"),
		pane_columns: numberField(record, "pane_columns"),
		tab_id: numberField(record, "tab_id"),
		tab_position: numberField(record, "tab_position"),
		is_focused: booleanField(record, "is_focused"),
		terminal_command: stringField(record, "terminal_command"),
		pane_command: stringField(record, "pane_command"),
		title: stringField(record, "title"),
	};
}

/**
 * Decode `zellij action list-panes --json` output. Returns undefined when the
 * output is valid JSON but not an array; throws `SyntaxError` for invalid JSON.
 * Entries that are not objects with a numeric `id` can never match a pane id
 * and are skipped.
 */
export function parseZellijPanes(output: string): ZellijPaneSnapshot[] | undefined {
	const parsed = parseCliJson(output);

	if (!Array.isArray(parsed)) return undefined;

	return parsed.flatMap((entry) => {
		const pane = isCliJsonObject(entry) ? decodeZellijPane(entry) : undefined;

		return pane ? [pane] : [];
	});
}
