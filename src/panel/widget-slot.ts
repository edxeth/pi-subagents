import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Container, Text, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { PANEL_TOGGLE_MARKS, type PanelName } from "./panel-collapse.ts";
import { onStopMark } from "./stop-mark.ts";

// WARNING: clickable is true only in Pi's fullscreen mode, the one that sends mouse events; a mark that only a click uses is drawn only then.
type Draw = (width: number, clickable: boolean) => readonly string[];

const drawNothing: Draw = () => [];

// WARNING: draws the lines as Pi draws a widget set as text (one cell of padding on each side); the lines already keep within Pi's MAX_WIDGET_LINES.
export function textPanel(lines: readonly string[]) {
	const panel = new Container();

	for (const line of lines) panel.addChild(new Text(line, 1, 0));

	return (width: number) => panel.render(width);
}

// WARNING: the widget keys Pi files the panels under, top panel first. Pi stacks the panels above the editor in the order they were set; a panel shown sets again every shown panel listed after it, so this order holds whatever started first.
export const PANEL_KEYS = { jobs: "background-jobs", agents: "subagent-status" } as const satisfies Record<
	PanelName,
	string
>;

const PANEL_ORDER = Object.values(PANEL_KEYS);

type Placed = { rank: number; ui: ExtensionUIContext; place: () => void };

const placed = new Set<Placed>();

function onToggleMark(line: string | undefined, column: number) {
	if (line === undefined) return false;

	return Object.values(PANEL_TOGGLE_MARKS).some((mark) => {
		const at = line.indexOf(mark);

		if (at < 0) return false;
		const start = visibleWidth(line.slice(0, at));

		return column >= start && column < start + visibleWidth(mark);
	});
}

// WARNING: Pi's setWidget deletes the key and adds it back last, so a panel set again on each refresh swaps places with the other panels above the editor. A slot sets its panel once and then redraws it in place.
// WARNING: a left click on the [-] or [+] mark of the panel's first row calls onToggleClick, and one on the [x] of a later row calls onStopClick with what stopAt names for that row. stopAt answers for the rows as last drawn, and a redraw between press and release that puts another row there opens nothing. Pi routes mouse events to components only in its fullscreen mode; an older Pi ignores handleMouse. A click anywhere else stays unhandled, so text selection keeps working.
export function createWidgetSlot<Target extends object | string = string>(
	panel: PanelName,
	options: {
		onToggleClick?: () => void;
		stopAt?: (row: number) => Target | undefined;
		onStopClick?: (target: Target) => void;
	} = {},
) {
	const key = PANEL_KEYS[panel];
	const rank = PANEL_ORDER.indexOf(key);
	let draw = drawNothing;
	let current: Placed | undefined;
	let tui: TUI | undefined;
	let drawn: readonly string[] = [];
	let pressed: Target | undefined;

	const stopUnder = (event: TuiMouseEvent) =>
		event.y > 0 && onStopMark(drawn[event.y], event.x) ? options.stopAt?.(event.y) : undefined;

	const drop = () => {
		if (current) placed.delete(current);
		current = undefined;
		tui = undefined;
		draw = drawNothing;
	};

	return {
		show(ui: ExtensionUIContext, next: Draw) {
			draw = next;

			if (current?.ui === ui) {
				tui?.requestRender();

				return;
			}

			if (current) placed.delete(current);

			const place = () =>
				ui.setWidget(
					key,
					(owner) => {
						tui = owner;

						return {
							render: (width: number) => {
								drawn = [...draw(width, owner.mode === "fullscreen")];

								return drawn;
							},
							invalidate() {},
							handleMouse(event: TuiMouseEvent) {
								if (event.button !== "left") return undefined;

								if (event.type === "press") pressed = stopUnder(event);

								if (event.type !== "click") return undefined;

								if (event.y > 0) {
									const target = stopUnder(event);

									if (target === undefined || target !== pressed) return undefined;
									pressed = undefined;
									options.onStopClick?.(target);

									return { handled: true };
								}

								if (!options.onToggleClick || !onToggleMark(drawn[0], event.x)) return undefined;
								options.onToggleClick();

								return { handled: true };
							},
						};
					},
					{ placement: "aboveEditor" },
				);

			place();
			current = { rank, ui, place };

			const below = [...placed]
				.filter((other) => other.ui === ui && other.rank > rank)
				.toSorted((a, b) => a.rank - b.rank);

			for (const other of below) other.place();
			placed.add(current);
		},
		isShown() {
			return current !== undefined;
		},
		clear() {
			const ui = current?.ui;
			drop();
			ui?.setWidget(key, undefined);
		},
		// WARNING: call when Pi may have dropped the panel on its own (a new session context), so the next show sets it again.
		forget: drop,
	};
}
