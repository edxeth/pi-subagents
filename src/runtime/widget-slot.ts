import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Container, Text, type TUI } from "@earendil-works/pi-tui";

type Draw = (width: number) => readonly string[];

const drawNothing: Draw = () => [];

// WARNING: draws the lines as Pi draws a widget set as text (one cell of padding on each side); the lines already keep within Pi's MAX_WIDGET_LINES.
export function textPanel(lines: readonly string[]) {
	const panel = new Container();

	for (const line of lines) panel.addChild(new Text(line, 1, 0));

	return (width: number) => panel.render(width);
}

// WARNING: Pi's setWidget deletes the key and adds it back last, so a panel set again on each refresh swaps places with the other panels above the editor. A slot sets its panel once and then redraws it in place.
export function createWidgetSlot(key: string) {
	let draw = drawNothing;
	let shownOn: ExtensionUIContext | undefined;
	let tui: TUI | undefined;

	return {
		show(ui: ExtensionUIContext, next: Draw) {
			draw = next;

			if (shownOn === ui) {
				tui?.requestRender();

				return;
			}

			ui.setWidget(
				key,
				(owner) => {
					tui = owner;

					return { render: (width: number) => [...draw(width)], invalidate() {} };
				},
				{ placement: "aboveEditor" },
			);
			shownOn = ui;
		},
		clear() {
			const ui = shownOn;
			shownOn = undefined;
			tui = undefined;
			draw = drawNothing;
			ui?.setWidget(key, undefined);
		},
		// WARNING: call when Pi may have dropped the panel on its own (a new session context), so the next show sets it again.
		forget() {
			shownOn = undefined;
			tui = undefined;
			draw = drawNothing;
		},
	};
}
