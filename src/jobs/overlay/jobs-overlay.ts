import { type Component, Key, matchesKey } from "@earendil-works/pi-tui";
import { feedNoteEditor, noteEditor } from "../../operator-stop/note-editor.ts";
import { stopReason } from "../../operator-stop/stop-form.ts";
import { pressesActionKey } from "../../keybindings/extension-keybindings.ts";
import { fitLine } from "../../text/overlay-rows.ts";
import type { MoveResult } from "./foreground-move-route.ts";
import type { SendResult } from "./job-message-route.ts";
import type { JobsData, JobsUi } from "./jobs-data.ts";
import { inlinePlain, multilinePlain } from "../../text/plain-text.ts";
import {
	commandIsLong,
	frameLines,
	hintRows,
	type JobsPaint,
	jobViewLines,
	resultRows,
	treeRows,
} from "./jobs-render.ts";
import { fittedSheet, refreshSheet, type Sheet, sheetHints, sheetKeyAction } from "./jobs-sheets.ts";
import { logEvidence, type LogSnapshot } from "./jobs-source.ts";
import {
	canStop,
	isForeground,
	isOwnJobKey,
	isRunning,
	jobGroups,
	jobKey,
	jobKeys,
	jobRoute,
	jobsLayout,
	type ListedJob,
	type MemberJobs,
	moveRoute,
	ownJobKey,
} from "./jobs-tree.ts";
import { LogScroll } from "./log-scroll.ts";

// WARNING: DESIGN.md "Message": a send's result line replaces the hints for this long.
const RESULT_MS = 3000;

// WARNING: DESIGN.md "Refresh": the subagents' tree, state files and logs are read this often while the overlay is open.
const TICK_MS = 1000;

const LAST_LINES = 20;

const BODY_MAX = 30;

const BODY_MIN = 3;

const FRAME_ROWS = 5;

// WARNING: Pi's fullscreen dock cuts the editor slot from its bottom: leave Pi's footer (2 rows), 2 transcript rows and one spare.
const HOST_ROWS = 5;

// WARNING: DESIGN.md "spacing" body-height: sized to its content, capped so the frame, the wrapped hints, Pi's footer and a few transcript rows fit the terminal.
function bodyCap(terminalRows: number, footerRows: number) {
	return Math.max(BODY_MIN, Math.min(BODY_MAX, terminalRows - FRAME_ROWS - footerRows - HOST_ROWS));
}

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
	private own: ListedJob[] = [];
	private members: MemberJobs[] = [];
	private selected: string | undefined;
	private selectedIndex = 0;
	private screen: "list" | "job" = "list";
	private readonly scroll = new LogScroll();
	private sheet: Sheet | undefined;
	// WARNING: the move sheet whose whole limit is on screen, and the terminal's size then; undefined once its draft changes.
	private limitDrawn: { sheet: Sheet; columns: number; rows: number } | undefined;
	private result: ShownResult | undefined;
	private cancelResult: (() => void) | undefined;
	private readonly logs = new Map<string, LogSnapshot>();
	private readonly pending = new Set<AbortController>();
	private readonly stops: Array<() => void> = [];
	private width: number | undefined;
	private finished = false;
	private onlyStops = false;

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

	// WARNING: for a click on a job's [x], whose view has just checked that the job can be stopped.
	openOnlyStop(id: string) {
		const key = ownJobKey(id);
		const job = this.jobs().find((listed) => jobKey(listed) === key);

		if (!job || !canStop(job)) return;
		this.select(job);
		this.reconcile();
		this.openStopSheet();
		this.onlyStops = true;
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

		for (const key of this.logs.keys()) if (!isOwnJobKey(key)) this.logs.delete(key);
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
		for (const key of this.logs.keys()) if (isOwnJobKey(key)) this.logs.delete(key);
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
		this.leaveSheet(text);

		if (!this.finished) this.showResult({ kind: "info", text });
	}

	// WARNING: an overlay opened for one stop ends with that form: the operator came from the panel, not from the list.
	private leaveSheet(notice?: string) {
		this.sheet = undefined;

		if (this.onlyStops && this.tearDown()) this.ui.done(notice);
	}

	private current() {
		return this.jobs().find((job) => jobKey(job) === this.selected);
	}

	private select(job: ListedJob | undefined) {
		const key = job === undefined ? undefined : jobKey(job);

		if (key !== this.selected) this.scroll.follow();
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

		if (key === this.selected) this.scroll.noteRead(read);

		return read;
	}

	private withLog(act: (latest: () => LogSnapshot) => void) {
		const job = this.current();

		if (job) act(() => this.logOf(job));
	}

	private page(direction: 1 | -1) {
		this.withLog((latest) => this.scroll.page(direction, latest));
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

	private newDraft() {
		this.clearResult();

		return { serial: ++this.sheets, editor: noteEditor(this.ui.tui, this.ui.theme) };
	}

	private openStopSheet() {
		const job = this.current();

		if (job && canStop(job)) this.sheet = { kind: "stop", ...this.newDraft(), job, wake: true };
	}

	private openMessageSheet() {
		const job = this.current();

		if (!job || isForeground(job)) return;
		const route = jobRoute(job);

		if (route.kind !== "none") {
			this.sheet = { kind: "message", ...this.newDraft(), job, gone: false, sending: false };
		} else if (isRunning(job)) this.showResult({ kind: "error", text: `Not sent: ${route.reason}` });
	}

	private openMoveSheet() {
		const job = this.current();

		if (!job || !isForeground(job)) return;
		const route = moveRoute(job.owner);

		if (route.kind === "none") this.showResult({ kind: "error", text: `Not moved: ${route.reason}` });
		else this.sheet = { kind: "move", ...this.newDraft(), job, sending: false };
	}

	// WARNING: Enter moves only while the whole limit fits beside the draft as it is now, and after a render drew it at this size: a key pressed before that render, or after a resize, moves nothing.
	private moveRefusal(sheet: Sheet) {
		const { columns, rows } = this.ui.tui.terminal;

		if (this.frame(this.drawnWidth(), this.current()).sheet?.disclosed !== true) {
			return "make the terminal taller to read what the move means";
		}

		const drawn = this.limitDrawn;

		return drawn?.sheet === sheet && drawn.columns === columns && drawn.rows === rows
			? undefined
			: "what the move means was not on screen yet; read it, then press Enter";
	}

	private submitMove(sheet: Sheet & { kind: "move" }) {
		if (sheet.sending) return;
		const refusal = this.moveRefusal(sheet);

		if (refusal !== undefined) {
			this.showResult({ kind: "error", text: `Not moved: ${refusal}` });

			return;
		}

		const note = multilinePlain(sheet.editor.getExpandedText()).trim();

		void this.submit(sheet, (signal) => this.data.move(sheet.job, note, signal));
	}

	// WARNING: a result belongs to the sheet that asked for it and to this mounted overlay: after close, or once its sheet is no longer shown, it does nothing. A refusal keeps the sheet, and with it the draft; a move's sheet goes once its call left the list.
	private async submit(
		sheet: Sheet & { kind: "message" | "move" },
		request: (signal: AbortSignal) => Promise<MoveResult>,
	) {
		const controller = new AbortController();

		sheet.sending = true;
		this.pending.add(controller);
		const result = await request(controller.signal);

		this.pending.delete(controller);

		if (this.finished) return;
		sheet.sending = false;

		if (this.sheet !== sheet) return;
		const listed = this.jobs().some((job) => jobKey(job) === jobKey(sheet.job));

		if (result.kind !== "error" || (sheet.kind === "move" && !listed)) this.sheet = undefined;

		// WARNING: a moved call of this session hands the selection to its job, which takes the row's place.
		if (result.jobId !== undefined && sheet.job.owner.kind === "own") {
			this.own = this.data.own();
			this.selected = ownJobKey(result.jobId);
			this.scroll.follow();
			this.reconcile();
		}

		this.showResult(result);
		this.repaint();
	}

	private submitStop(sheet: Sheet & { kind: "stop" }) {
		// WARNING: a stop tells its listeners before it returns; a form still open then would close as "already stopping".
		this.sheet = undefined;
		const outcome = this.data.stop(sheet.job, sheet.job.plainStop ? undefined : stopReason(sheet));

		if (outcome === "ended") this.closeSheetWith("already ended");
		else this.leaveSheet();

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

		void this.submit(sheet, (signal) => this.data.send(sheet.job, text.trim(), evidence, signal));
	}

	// WARNING: the overlay's own controls and a focused text field take a key first; a configured jobs.list.toggle key closes the overlay only when none of them used it.
	handleInput(data: string) {
		if (this.finished) return;

		const used = this.sheet
			? this.handleSheetInput(this.sheet, data)
			: this.screen === "job"
				? this.handleJobInput(data)
				: this.handleListInput(data);

		if (!used && pressesActionKey(data, "jobs.list.toggle")) {
			this.close();

			return;
		}

		this.repaint();
	}

	private handleSheetInput(sheet: Sheet, data: string) {
		const action = sheetKeyAction(sheet, data);

		if (action === "cancel") this.leaveSheet();
		else if (action === "wake" && sheet.kind === "stop") sheet.wake = !sheet.wake;
		else if (action === "submit" && sheet.kind === "move") this.submitMove(sheet);
		else if (action === "submit" && sheet.kind === "stop") this.submitStop(sheet);
		else if (action === "submit" && sheet.kind === "message") this.submitMessage(sheet);
		else if (action === "edit") {
			this.limitDrawn = undefined;
			feedNoteEditor(sheet.editor, data);
		}

		return action !== undefined;
	}

	private handleCommonKeys(data: string) {
		if (matchesKey(data, "k")) this.openStopSheet();
		else if (matchesKey(data, "m")) this.openMessageSheet();
		else if (matchesKey(data, "b")) this.openMoveSheet();
		else return false;

		return true;
	}

	private handleListInput(data: string) {
		const split = jobsLayout(this.drawnWidth()) === "split";

		if (matchesKey(data, Key.escape)) this.close();
		else if (matchesKey(data, Key.up)) this.move(-1);
		else if (matchesKey(data, Key.down)) this.move(1);
		else if (matchesKey(data, Key.enter) && this.current()) this.screen = "job";
		else if (matchesKey(data, Key.pageUp)) {
			if (split) this.page(-1);
		} else if (matchesKey(data, Key.pageDown)) {
			if (split) this.page(1);
		} else return this.handleCommonKeys(data);

		return true;
	}

	private handleJobInput(data: string) {
		if (matchesKey(data, Key.escape)) {
			this.screen = "list";
			this.scroll.follow();
		} else if (matchesKey(data, Key.up)) this.withLog((latest) => this.scroll.scroll(-1, latest));
		else if (matchesKey(data, Key.down)) this.withLog((latest) => this.scroll.scroll(1, latest));
		else if (matchesKey(data, Key.pageUp)) this.page(-1);
		else if (matchesKey(data, Key.pageDown)) this.page(1);
		else if (matchesKey(data, Key.end)) this.scroll.follow();
		else if (matchesKey(data, Key.home)) this.withLog((latest) => this.scroll.toStart(latest));
		else if (matchesKey(data, Key.ctrl("o"))) {
			const job = this.current();

			if (job && commandIsLong(job, this.drawnWidth(), this.paint())) {
				this.scroll.toggleCommand(() => this.logOf(job));
			}
		} else return this.handleCommonKeys(data);

		return true;
	}

	private drawnWidth() {
		return this.width ?? this.ui.tui.terminal.columns;
	}

	private paint() {
		return { theme: this.ui.theme, highlight: this.ui.highlight, now: this.data.now() } satisfies JobsPaint;
	}

	private jobView(job: ListedJob, width: number, height: number) {
		const view = jobViewLines(job, this.logOf(job), width, height, this.scroll, this.paint());

		this.scroll.noteDrawn(view);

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
			screen === "job" && job !== undefined && (this.scroll.expanded || commandIsLong(job, width, this.paint()));

		const paused = job !== undefined && isRunning(job) && this.scroll.newOutput !== undefined;

		return hintRows(jobKeys(screen, job, { commandCut, paused }), width, theme);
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

		const { columns, rows } = this.ui.tui.terminal;

		this.limitDrawn = this.sheet && fitted?.disclosed === true ? { sheet: this.sheet, columns, rows } : undefined;

		const sheet = fitted?.lines ?? [];
		const room = cap - sheet.length;
		const base = room > 0 && !this.onlyStops ? this.body(width, room, job) : [];

		return frameLines(width, this.titleRight(job), [...base, ...sheet], footer, this.ui.theme);
	}
}
