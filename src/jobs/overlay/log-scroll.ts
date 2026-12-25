import type { LogSnapshot } from "./jobs-source.ts";

export interface NewOutput {
	lines: number;
	// WARNING: false once a read could not say how many lines arrived (a cut log, a gap wider than the window, the state file's tail): the count is then a lower bound and is not shown.
	exact: boolean;
}

// WARNING: counts the lines that ended after `before` was read, from the byte offsets of `after`, so the count never depends on how much of the log one window holds.
function outputSince(before: LogSnapshot, after: LogSnapshot) {
	if (before === after) return { lines: 0, exact: true } satisfies NewOutput;

	if (after.kind === "unavailable") return { lines: 0, exact: true } satisfies NewOutput;

	if (before.kind === "unavailable") return { lines: 0, exact: after.lines.length === 0 } satisfies NewOutput;

	if (before.kind === "tail" || after.kind === "tail") {
		const same =
			before.lines.length === after.lines.length && before.lines.every((line, at) => line === after.lines[at]);

		return { lines: 0, exact: same } satisfies NewOutput;
	}

	return {
		lines: after.ends.filter((end) => end > before.size).length,
		exact: after.size >= before.size && after.from <= before.size,
	} satisfies NewOutput;
}

export interface DrawnRows {
	rows: number;
	room: number;
	top: number;
}

// WARNING: README (/jobs overlay): the log follows its end until the operator scrolls up or expands the command; then the log as it was stays on its rows, and what arrives is only counted, until End or a scroll past the bottom.
export class LogScroll {
	expanded = false;
	private paused: { frozen: LogSnapshot; seen: LogSnapshot; fresh: NewOutput; top: number } | undefined;
	private drawn: DrawnRows = { rows: 0, room: 1, top: 0 };

	// WARNING: undefined while the log follows its end.
	get newOutput() {
		return this.paused?.fresh;
	}

	shownLog(latest: LogSnapshot) {
		return this.paused?.frozen ?? latest;
	}

	topOf(maxTop: number) {
		return this.paused === undefined ? maxTop : Math.min(this.paused.top, maxTop);
	}

	noteDrawn({ rows, room, top }: DrawnRows) {
		this.drawn = { rows, room, top };
	}

	noteRead(read: LogSnapshot) {
		if (this.paused === undefined) return;
		const { fresh, seen } = this.paused;
		const arrived = outputSince(seen, read);

		this.paused.fresh = { lines: fresh.lines + arrived.lines, exact: fresh.exact && arrived.exact };
		this.paused.seen = read;
	}

	follow() {
		this.paused = undefined;
		this.expanded = false;
	}

	scroll(rows: number, latest: () => LogSnapshot) {
		const maxTop = Math.max(0, this.drawn.rows - this.drawn.room);
		const next = Math.max(0, Math.min(maxTop, this.drawn.top + rows));
		const atBottom = this.drawn.top >= maxTop;

		// WARNING: an expanded command shows the document's last page first; a scroll past it resumes following and collapses the command.
		if (rows > 0 && next >= maxTop && (!this.expanded || atBottom)) this.follow();
		else if (this.paused !== undefined) this.paused.top = next;
		else if (next < maxTop) this.pause(next, latest());
	}

	page(direction: 1 | -1, latest: () => LogSnapshot) {
		this.scroll(direction * this.drawn.room, latest);
	}

	toStart(latest: () => LogSnapshot) {
		this.scroll(-this.drawn.rows, latest);
	}

	toggleCommand(latest: () => LogSnapshot) {
		if (this.expanded) {
			this.follow();

			return;
		}

		this.expanded = true;

		if (this.paused === undefined) this.pause(0, latest());
		else this.paused.top = 0;
	}

	private pause(top: number, log: LogSnapshot) {
		this.paused = { frozen: log, seen: log, fresh: { lines: 0, exact: true }, top };
	}
}
