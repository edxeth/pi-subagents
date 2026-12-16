import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Container, Text, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { PANEL_TOGGLE_MARKS } from "./panel-collapse.ts";

type Draw = (width: number) => readonly string[];

const drawNothing: Draw = () => [];

// WARNING: draws the lines as Pi draws a widget set as text (one cell of padding on each side); the lines already keep within Pi's MAX_WIDGET_LINES.
export function textPanel(lines: readonly string[]) {
	const panel = new Container();

	for (const line of lines) panel.addChild(new Text(line, 1, 0));

	return (width: number) => panel.render(width);
}

// WARNING: Pi stacks the panels above the editor in the order they were set; a panel shown sets again every shown panel listed after it, so this order (top first) holds whatever started first.
const PANEL_ORDER = ["background-jobs", "subagent-status"] as const;

type PanelKey = (typeof PANEL_ORDER)[number];

type Placed = { rank: number; ui: ExtensionUIContext; place: () => void };

const placed = new Set<Placed>();

// WARNING: Pi's setWidget deletes the key and adds it back last, so a panel set again on each refresh swaps places with the other panels above the editor. A slot sets its panel once and then redraws it in place.
function onToggleMark(line: string | undefined, column: number) {
	if (line === undefined) return false;

	return Object.values(PANEL_TOGGLE_MARKS).some((mark) => {
		const at = line.lastIndexOf(mark);

		if (at < 0) return false;
		const start = visibleWidth(line.slice(0, at));

		return column >= start && column < start + visibleWidth(mark);
	});
}

// WARNING: a left click on the [-] or [+] mark of the panel's first row calls onToggleClick. Pi routes mouse events to components only in its fullscreen mode; an older Pi ignores handleMouse. A click anywhere else stays unhandled, so text selection keeps working.
export function createWidgetSlot(key: PanelKey, options: { onToggleClick?: () => void } = {}) {
	const rank = PANEL_ORDER.indexOf(key);
	let draw = drawNothing;
	let current: Placed | undefined;
	let tui: TUI | undefined;
	let drawn: readonly string[] = [];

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
								drawn = [...draw(width)];

								return drawn;
							},
							invalidate() {},
							handleMouse(event: TuiMouseEvent) {
								if (!options.onToggleClick || event.type !== "click" || event.button !== "left" || event.y !== 0)
									return undefined;

								if (!onToggleMark(drawn[0], event.x)) return undefined;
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
		clear() {
			const ui = current?.ui;
			drop();
			ui?.setWidget(key, undefined);
		},
		// WARNING: call when Pi may have dropped the panel on its own (a new session context), so the next show sets it again.
		forget: drop,
	};
}
