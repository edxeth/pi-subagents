import { EventEmitter, once } from "node:events";
import { FixtureTui } from "./tui-stub.ts";

const LONGEST_TIMER_MS = 2 ** 31 - 1;

export class RedrawTui extends FixtureTui {
	private readonly redraws = new EventEmitter();

	override requestRender(force?: boolean) {
		super.requestRender(force);
		this.redraws.emit("redraw");
	}

	async redrawnUntil(shows: () => boolean) {
		// WARNING: a panel's watchers and timers are unref'd, so without a live timer node:test cancels the waiting test.
		const keepAlive = setTimeout(() => {}, LONGEST_TIMER_MS);

		try {
			// oxlint-disable-next-line no-await-in-loop -- each check follows the redraw before it
			while (!shows()) await once(this.redraws, "redraw");
		} finally {
			clearTimeout(keepAlive);
		}
	}
}
