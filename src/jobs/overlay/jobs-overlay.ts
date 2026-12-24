import { type Component, Key, matchesKey } from "@earendil-works/pi-tui";
import type { OperatorStop } from "../background-jobs.ts";
import { keysOf } from "../../keybindings/extension-keybindings.ts";
import { fitLine } from "../../manager/render-helpers.ts";
import type { MoveResult } from "./foreground-move-route.ts";
import { jobRoute, type SendResult } from "./job-message-route.ts";
import { bodyCap } from "./jobs-body-height.ts";
import type { JobsData, JobsUi } from "./jobs-data.ts";
import { inlinePlain, multilinePlain } from "../../text/jobs-plain-text.ts";
import {
	commandIsLong,
	frameLines,
	freshScroll,
	hintRows,
	type JobsPaint,
	type JobView,
	jobViewLines,
	type LogScroll,
	resultRows,
	treeRows,
} from "./jobs-render.ts";
import { fittedSheet, refreshSheet, type Sheet, sheetEditor, sheetHints, sheetKeyAction } from "./jobs-sheets.ts";
import { logEvidence, type LogSnapshot, outputSince } from "./jobs-source.ts";
import {
	canStop,
	isForeground,
	isRunning,
	jobGroups,
	jobKey,
	jobKeys,
	jobsLayout,
	type ListedJob,
	type MemberJobs,
	moveRoute,
} from "./jobs-tree.ts";
import { feedSheet, moveDisclosureRefusal, recordMoveDisclosure } from "./move-disclosure.ts";

// WARNING: DESIGN.md "Message": a send's result line replaces the hints for this long.
const RESULT_MS = 3000;

// WARNING: DESIGN.md "Refresh": the subagents' tree, state files and logs are read this often while the overlay is open.
const TICK_MS = 1000;

const LAST_LINES = 20;

// WARNING: a result belongs to the place it was shown in (the screen, the selected job and the open sheet); leaving that place retires it.
interface ShownResult {
	kind: SendResult["kind"] | "info";
	text: string;
	place: string;
}

export class JobsOverlay implements Component {
	// WARNING: Pi's fullscreen mode takes PgUp/PgDn for its transcript unless the focused component asks for them (pi-tui `capturesViewportInput`).
	readonly capturesViewportInput = true;
	private sheets = 0;
	// WARNING: the paused job's log as last read, the base for counting what arrives next.
	private seen: LogSnapshot | undefined;
	private own: ListedJob[] = [];
	private members: MemberJobs[] = [];
	private selected: string | undefined;
	private selectedIndex = 0;
	private screen: "list" | "job" = "list";
	private scroll: LogScroll = freshScroll();
	private sheet: Sheet | undefined;
	private result: ShownResult | undefined;
	private cancelResult: (() => void) | undefined;
	private readonly logs = new Map<string, LogSnapshot>();
	private readonly pending = new Set<AbortController>();
	private readonly stops: Array<() => void> = [];
	private lastView: Pick<JobView, "rows" | "room" | "top"> = { rows: 0, room: 1, top: 0 };
	private width: number | undefined;
	private finished = false;

	private readonly data: JobsData;
	private readonly ui: JobsUi;

	constructor(data: JobsData, ui: JobsUi) {
		this.data = data;
		this.ui = ui;
		this.own = data.own();
		this.members = data.members();
		this.reconcile();
		this.stops.push(
			ui.schedule.every(TICK_MS, () => this.tick()),
			data.subscribe({ jobs: () => this.ownChanged(), output: () => this.ownOutput() }),
		);
	}

	// WARNING: closing cancels every receipt wait (a letter already published stays sent), the result timer, the tick and the subscriptions.
	close() {
		if (this.tearDown()) this.ui.done();
	}

	private tearDown() {
		if (this.finished) return false;
		this.finished = true;

		for (const controller of this.pending) controller.abort();
		this.pending.clear();
		this.clearResult();

		for (const stop of this.stops.splice(0)) stop();

		return true;
	}

	invalidate() {}

	private repaint() {
		if (!this.finished) this.ui.tui.requestRender();
	}

	private tick() {
		if (this.finished) return;
		this.members = this.data.members();

		for (const key of this.logs.keys()) if (!key.startsWith("own/")) this.logs.delete(key);
		this.reconcile();
		this.repaint();
	}

	private ownChanged() {
		if (this.finished) return;
		this.own = this.data.own();
		this.dropOwnLogs();
		this.reconcile();
		this.repaint();
	}

	private ownOutput() {
		if (this.finished) return;
		this.dropOwnLogs();
		this.repaint();
	}

	private dropOwnLogs() {
		for (const key of this.logs.keys()) if (key.startsWith("own/")) this.logs.delete(key);
	}

	private groups() {
		return jobGroups(this.own, this.members);
	}

	private jobs() {
		return this.groups().flatMap((group) => group.jobs);
	}

	private reconcile() {
		const jobs = this.jobs();
		const sheet = this.sheet;
		const at = jobs.findIndex((job) => jobKey(job) === this.selected);

		if (at >= 0) this.selectedIndex = at;
		else {
			this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, jobs.length - 1));
			this.select(jobs[this.selectedIndex]);
		}

		const closed = sheet === undefined ? undefined : refreshSheet(sheet, jobs);

		if (closed !== undefined) this.closeSheetWith(closed);
	}

	private closeSheetWith(text: string) {
		this.sheet = undefined;
		this.showResult({ kind: "info", text });
	}

	private current() {
		return this.jobs().find((job) => jobKey(job) === this.selected);
	}

	private select(job: ListedJob | undefined) {
		const key = job === undefined ? undefined : jobKey(job);

		if (key !== this.selected) this.scroll = freshScroll();
		this.selected = key;
	}

	private move(step: number) {
		const jobs = this.jobs();

		if (jobs.length === 0) return;
		this.selectedIndex = Math.max(0, Math.min(jobs.length - 1, this.selectedIndex + step));
		this.select(jobs[this.selectedIndex]);
	}

	private logOf(job: ListedJob) {
		const key = jobKey(job);
		const kept = this.logs.get(key);

		if (kept !== undefined) return kept;
		const read = this.data.log(job);

		this.logs.set(key, read);

		if (key === this.selected && !this.scroll.following && this.seen !== undefined) {
			const arrived = outputSince(this.seen, read);

			this.scroll.fresh = {
				lines: this.scroll.fresh.lines + arrived.lines,
				exact: this.scroll.fresh.exact && arrived.exact,
			};
			this.seen = read;
		}

		return read;
	}

	private pause(job: ListedJob) {
		const now = this.logOf(job);

		this.scroll.frozen = now;
		this.scroll.fresh = { lines: 0, exact: true };
		this.seen = now;
	}

	private scrollLog(rows: number) {
		const job = this.current();

		if (!job) return;
		const { top, rows: total, room } = this.lastView;
		const maxTop = Math.max(0, total - room);
		const next = Math.max(0, Math.min(maxTop, top + rows));
		const atBottom = top >= maxTop;

		if (rows < 0 && this.scroll.following) this.pause(job);
		this.scroll.top = next;

		// WARNING: an expanded command shows the document's last page first; a scroll past it resumes following and collapses the command.
		if (next >= maxTop && rows > 0 && (!this.scroll.expanded || atBottom)) this.follow();
		else if (next < maxTop) this.scroll.following = false;
	}

	private follow() {
		this.scroll.following = true;
		this.scroll.frozen = undefined;
		this.scroll.expanded = false;
		this.seen = undefined;
	}

	private toggleCommand() {
		const job = this.current();

		if (!job) return;
		this.scroll.expanded = !this.scroll.expanded;

		if (this.scroll.expanded) {
			if (this.scroll.following) this.pause(job);
			this.scroll.following = false;
			this.scroll.top = 0;
		} else this.follow();
	}

	private place() {
		return `${this.screen}|${this.selected ?? ""}|${this.sheet?.serial ?? ""}`;
	}

	private showResult(result: Omit<ShownResult, "place">) {
		this.clearResult();
		const shown = { ...result, place: this.place() };

		this.result = shown;
		this.cancelResult = this.ui.schedule.after(RESULT_MS, () => {
			if (this.result !== shown) return;
			this.result = undefined;
			this.cancelResult = undefined;
			this.repaint();
		});
	}

	private retireResult() {
		if (this.result !== undefined && this.result.place !== this.place()) this.clearResult();
	}

	private clearResult() {
		this.cancelResult?.();
		this.cancelResult = undefined;
		this.result = undefined;
	}

	private openSheet(kind: Sheet["kind"]) {
		const job = this.current();

		if (!job || (kind === "stop" && !canStop(job)) || (kind === "move") !== isForeground(job)) return;
		const route = jobRoute(job);
		const move = moveRoute(job);

		if (kind === "move" && move.kind === "none") {
			this.showResult({ kind: "error", text: `Not moved: ${move.reason}` });

			return;
		}

		if (kind === "message" && route.kind === "none") {
			if (isRunning(job)) this.showResult({ kind: "error", text: `Not sent: ${route.reason}` });

			return;
		}

		const editor = sheetEditor(this.ui.tui, this.ui.theme);
		const serial = ++this.sheets;

		this.clearResult();

		if (kind === "stop") this.sheet = { kind, serial, job, editor, wake: true };
		else if (kind === "message") this.sheet = { kind, serial, job, editor, gone: false, sending: false };
		else this.sheet = { kind, serial, job, editor, sending: false };
	}

	private submitMove(sheet: Sheet & { kind: "move" }) {
		if (sheet.sending) return;

		const shown = this.frame(this.width ?? this.ui.tui.terminal.columns, this.current()).sheet?.disclosed === true;
		const refusal = moveDisclosureRefusal(sheet, shown, this.width, this.ui.tui.terminal);

		if (refusal !== undefined) {
			this.showResult({ kind: "error", text: `Not moved: ${refusal}` });

			return;
		}

		const note = multilinePlain(sheet.editor.getExpandedText()).trim();
		const controller = new AbortController();

		sheet.sending = true;
		this.pending.add(controller);
		void this.data.move(sheet.job, note, controller.signal).then(
			(result) => this.moved(sheet, controller, result),
			(error) =>
				this.moved(sheet, controller, {
					kind: "error",
					text: `Not moved: ${error instanceof Error ? error.message : String(error)}`,
				}),
		);
	}

	// WARNING: a moved call of this session hands the selection to its job, which takes the row's place (README, /jobs overlay).
	private moved(sheet: Sheet & { kind: "move" }, controller: AbortController, result: MoveResult) {
		this.pending.delete(controller);

		if (this.finished) return;
		sheet.sending = false;

		if (this.sheet !== sheet) return;
		const listed = this.jobs().some((job) => jobKey(job) === jobKey(sheet.job));

		if (result.kind !== "error" || !listed) this.sheet = undefined;

		if (result.jobId !== undefined && sheet.job.owner.kind === "own") {
			this.own = this.data.own();
			this.selected = `own/${result.jobId}`;
			this.scroll = freshScroll();
		}

		this.reconcile();
		this.showResult(result);
		this.repaint();
	}

	private submitStop(sheet: Sheet & { kind: "stop" }) {
		const note = multilinePlain(sheet.editor.getExpandedText()).trim();
		const reason: OperatorStop = { by: "operator", wake: sheet.wake };

		if (note !== "") reason.note = note;
		this.sheet = undefined;

		if (this.data.stop(sheet.job, sheet.job.plainStop ? undefined : reason) === "ended") {
			this.showResult({ kind: "info", text: "already ended" });
		}

		this.ownChanged();
	}

	private submitMessage(sheet: Sheet & { kind: "message" }) {
		const text = multilinePlain(sheet.editor.getExpandedText());

		if (sheet.sending || text.trim() === "") return;

		if (sheet.gone) {
			this.showResult({ kind: "error", text: `Not sent: ${inlinePlain(sheet.job.id)} left the list` });

			return;
		}

		const evidence = logEvidence(this.logOf(sheet.job), LAST_LINES);
		const controller = new AbortController();

		sheet.sending = true;
		this.pending.add(controller);
		void this.data.send(sheet.job, text.trim(), evidence, controller.signal).then(
			(result) => this.delivered(sheet, controller, result),
			(error) =>
				this.delivered(sheet, controller, {
					kind: "error",
					text: `Not sent: ${error instanceof Error ? error.message : String(error)}`,
				}),
		);
	}

	// WARNING: a receipt belongs to the sheet that sent it and to this mounted overlay: after close, or once its sheet is no longer shown, it does nothing.
	private delivered(sheet: Sheet & { kind: "message" }, controller: AbortController, result: SendResult) {
		this.pending.delete(controller);

		if (this.finished) return;
		sheet.sending = false;

		if (this.sheet !== sheet) return;

		if (result.kind !== "error") this.sheet = undefined;
		this.showResult(result);
		this.repaint();
	}

	// WARNING: README (keybindings): the overlay's own controls and a focused text field take a key first; a configured jobs.list.toggle key closes the overlay only when none of them used it.
	handleInput(data: string) {
		if (this.finished) return;

		const used = this.sheet
			? this.handleSheetInput(this.sheet, data)
			: this.screen === "job"
				? this.handleJobInput(data)
				: this.handleListInput(data);

		if (!used && keysOf("jobs.list.toggle").some((key) => matchesKey(data, key))) {
			this.close();

			return;
		}

		this.repaint();
	}

	private handleSheetInput(sheet: Sheet, data: string) {
		const action = sheetKeyAction(sheet, data);

		if (action === "cancel") this.sheet = undefined;
		else if (action === "wake" && sheet.kind === "stop") sheet.wake = !sheet.wake;
		else if (action === "submit" && sheet.kind === "move") this.submitMove(sheet);
		else if (action === "submit" && sheet.kind === "stop") this.submitStop(sheet);
		else if (action === "submit" && sheet.kind === "message") this.submitMessage(sheet);
		else if (action === "edit") feedSheet(sheet, data);

		return action !== undefined;
	}

	private handleCommonKeys(data: string) {
		if (matchesKey(data, "k")) this.openSheet("stop");
		else if (matchesKey(data, "m")) this.openSheet("message");
		else if (matchesKey(data, "b")) this.openSheet("move");
		else return false;

		return true;
	}

	private handleListInput(data: string) {
		const split = jobsLayout(this.ui.tui.terminal.columns) === "split";

		if (matchesKey(data, Key.escape)) this.close();
		else if (matchesKey(data, Key.up)) this.move(-1);
		else if (matchesKey(data, Key.down)) this.move(1);
		else if (matchesKey(data, Key.enter) && this.current()) this.screen = "job";
		else if (matchesKey(data, Key.pageUp)) {
			if (split) this.scrollLog(-this.lastView.room);
		} else if (matchesKey(data, Key.pageDown)) {
			if (split) this.scrollLog(this.lastView.room);
		} else return this.handleCommonKeys(data);

		return true;
	}

	private handleJobInput(data: string) {
		if (matchesKey(data, Key.escape)) {
			this.screen = "list";
			this.scroll = freshScroll();
		} else if (matchesKey(data, Key.up)) this.scrollLog(-1);
		else if (matchesKey(data, Key.down)) this.scrollLog(1);
		else if (matchesKey(data, Key.pageUp)) this.scrollLog(-this.lastView.room);
		else if (matchesKey(data, Key.pageDown)) this.scrollLog(this.lastView.room);
		else if (matchesKey(data, Key.end)) this.follow();
		else if (matchesKey(data, Key.home)) this.scrollLog(-this.lastView.rows);
		else if (matchesKey(data, Key.ctrl("o"))) {
			const job = this.current();

			if (job && commandIsLong(job, this.ui.tui.terminal.columns, this.paint())) this.toggleCommand();
		} else return this.handleCommonKeys(data);

		return true;
	}

	private paint() {
		return { theme: this.ui.theme, highlight: this.ui.highlight, now: this.data.now() } satisfies JobsPaint;
	}

	private jobView(job: ListedJob, width: number, height: number) {
		const view = jobViewLines(job, this.logOf(job), width, height, this.scroll, this.paint());

		this.lastView = view;

		return view;
	}

	private treeLines(width: number, height: number) {
		const tree = treeRows(this.groups(), this.selected, width, this.paint());
		const row = this.selected === undefined ? 0 : (tree.rows.get(this.selected) ?? 0);
		const start = Math.max(0, Math.min(row - height + 2, tree.lines.length - height));

		return { lines: tree.lines.slice(start, start + height), total: tree.lines.length };
	}

	private footer(width: number, job: ListedJob | undefined) {
		const { theme } = this.ui;

		if (this.result !== undefined) {
			const tone = this.result.kind === "sent" ? "success" : this.result.kind === "error" ? "error" : "muted";

			return resultRows(this.result.text, tone, width, theme);
		}

		if (this.sheet !== undefined) return hintRows(sheetHints(this.sheet), width, theme);

		const screen = this.screen === "job" ? "job" : jobsLayout(width) === "split" ? "split" : "list";

		const commandCut =
			screen === "job" && job !== undefined && !this.scroll.expanded && commandIsLong(job, width, this.paint());

		const expanded = screen === "job" && this.scroll.expanded;
		const paused = job !== undefined && isRunning(job) && !this.scroll.following;

		return hintRows(jobKeys(screen, job, { commandCut: commandCut || expanded, paused }), width, theme);
	}

	private titleRight(job: ListedJob | undefined) {
		if (this.screen === "job" && job) {
			return job.owner.kind === "own" ? "this session" : job.owner.path.map(inlinePlain).join(" › ");
		}

		const jobs = this.jobs();

		return jobs.length === 0 ? "" : `${jobs.filter(isRunning).length} running`;
	}

	private body(width: number, height: number, job: ListedJob | undefined) {
		if (!job) return [fitLine(` ${this.ui.theme.fg("muted", "No background jobs.")}`, width)];

		if (this.screen === "job") {
			const probe = this.jobView(job, width, height);

			return probe.natural < height ? this.jobView(job, width, probe.natural).lines : probe.lines;
		}

		if (jobsLayout(width) === "drill-in") return this.treeLines(width, height).lines;

		const left = Math.max(34, Math.min(46, Math.round(width * 0.38)));
		const right = width - left - 3;
		const tree = this.treeLines(left, height);
		const probe = this.jobView(job, right, height);
		const rows = Math.max(tree.lines.length, Math.min(height, probe.natural));
		const view = rows < height ? this.jobView(job, right, rows).lines : probe.lines;
		const divider = ` ${this.ui.theme.fg("borderMuted", "│")} `;

		return Array.from(
			{ length: rows },
			(_, row) => `${fitLine(tree.lines[row] ?? "", left)}${divider}${fitLine(view[row] ?? "", right)}`,
		);
	}

	// WARNING: a short terminal drops a sheet's leading blank and title first: its editor, its Wake choice, a move's limit and the hints stay.
	private frame(width: number, job: ListedJob | undefined) {
		const footer = this.footer(width, job);
		const cap = bodyCap(this.ui.tui.terminal.rows, footer.length);
		const sheet = this.sheet === undefined ? undefined : fittedSheet(this.sheet, width, this.ui.theme, cap);

		return { footer, cap, sheet };
	}

	render(width: number) {
		if (this.finished) return [];
		const job = this.current();

		if (this.screen === "job" && !job) this.screen = "list";
		this.retireResult();
		this.width = width;
		const { footer, cap, sheet: fitted } = this.frame(width, job);

		recordMoveDisclosure(this.sheet, fitted?.disclosed === true, width, this.ui.tui.terminal);

		const sheet = fitted?.lines ?? [];
		const room = cap - sheet.length;
		const base = room > 0 ? this.body(width, room, job) : [];

		return frameLines(width, this.titleRight(job), [...base, ...sheet], footer, this.ui.theme);
	}
}
