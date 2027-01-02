import { join } from "node:path";
import { mock } from "node:test";
import { findJob, stopJob } from "../../background-jobs.ts";
import { startBashJob } from "../../../../test/support/bash-jobs.ts";
import { LONG_COMMAND } from "../../../../test/support/job-waits.ts";
import { endStartedJobs } from "../../../../test/support/started-processes.ts";
import { hideJobPanel, installJobWidget, jobWidgetLines, openJobStopWith } from "../job-widget.ts";
import { expandedPanels } from "../../../../test/support/expanded-panels.ts";
import { requestSubagentBatchStop, resetSubagentBatchStopRequest } from "../../../child-run/coordinator-turn-stop.ts";
import type { SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { extensionContext, type RecordingUi, recordingUi } from "../../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { RENDERER_THEME_BACKGROUND, RENDERER_THEME_FOREGROUND, rendererTheme } from "../../../../test/support/theme.ts";
import { Theme } from "@earendil-works/pi-coding-agent";
import { FixtureTui } from "../../../../test/support/tui-stub.ts";
import { stripAnsi } from "../../../../test/support/overlay-harness.ts";
import { type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { setKeyTextPlatform } from "../../../keybindings/extension-keybindings.ts";

// WARNING: Pi names alt "option" on macOS; these expectations are written for the other platforms, whatever machine runs them.
setKeyTextPlatform("linux");

const plainTheme = { fg: (_tone: string, text: string) => text, bold: (text: string) => text };

function job(id: string, state: "running" | "exited", startedAt: number, command: string) {
	return { id, state, startedAt, command, cwd: "/w", logPath: "/w/" + id + ".log", logCuts: 0 };
}

function titledJob(id: string, startedAt: number, title: string) {
	return { ...job(id, "running", startedAt, "true"), title };
}

class ThrowingTheme extends Theme {
	failing = true;

	override fg(color: Parameters<Theme["fg"]>[0], text: string) {
		if (this.failing) throw new Error("theme draw failed");

		return super.fg(color, text);
	}

	override style(text: string, options: Parameters<Theme["style"]>[1]) {
		if (this.failing) throw new Error("theme draw failed");

		return super.style(text, options);
	}
}

function drawn(content: RecordingUi["widgets"][number]["content"], width: number) {
	assert.ok(
		content !== undefined && !Array.isArray(content),
		"the panel is a component that draws for the width it gets",
	);

	return content(new FixtureTui(width), rendererTheme()).render(width).map(stripAnsi);
}

function click(y: number, button: TuiMouseEvent["button"] = "left", x = 8) {
	return {
		type: "click",
		button,
		x,
		y,
		screenX: x,
		screenY: 20 + y,
		width: 80,
		height: 3,
		shift: false,
		alt: false,
		ctrl: false,
	} satisfies TuiMouseEvent;
}

// WARNING: a job's start and end tell the widget in the same turn, so a test asserts right after the start, or after `ended`, and never waits for a time.
function sleepJob(cwd: string) {
	let id = "";

	const ended = new Promise<void>((resolve) => {
		({ id } = startBashJob({
			command: LONG_COMMAND,
			cwd,
			logPathFor: (named) => join(cwd, named + ".log"),
			onEnd: () => resolve(),
		}));
	});

	return { id, ended };
}

void describe("background jobs widget", () => {
	afterEach(async () => {
		await endStartedJobs();
	});

	void it("shows a running job's time limit after its elapsed time, and a job without one as before", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");

		const lines = jobWidgetLines(
			plainTheme,
			[
				{ ...titledJob("j-0001", now - 34_000, "Dev server"), timeLimitMs: 1_800_000 },
				titledJob("j-0002", now - 12_000, "Watcher"),
			],
			now,
			80,
		);

		assert.deepEqual(lines, [
			"[-] Jobs · 2 running · 34s",
			"├─ ▸ Dev server · j-0001 · 34s of 30m",
			"└─ ▸ Watcher · j-0002 · 12s",
		]);
	});

	void it("lists running jobs as tree rows of title (a job without one: its command), id and elapsed time, the title taking all the room the id and the time leave", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");

		const lines = jobWidgetLines(
			plainTheme,
			[
				titledJob("j-0001", now - 130_000, "PHP dev server for the login tests"),
				job("j-0002", "exited", now - 5000, "echo done"),
				titledJob("j-0003", now - 12_000, "Bundle watcher"),
				job("j-0004", "running", now - 3_720_000, "cargo build --release " + "x".repeat(100)),
			],
			now,
			80,
		);

		assert.deepEqual(lines, [
			"[-] Jobs · 3 running · 62m 0s",
			"├─ ▸ Bundle watcher · j-0003 · 12s",
			`└─ ▸ cargo build --release ${"x".repeat(34)}… · j-0004 · 62m 0s`,
			"... (+1 more job — Ctrl+Alt+B to show all)",
		]);
		assert.deepEqual(
			jobWidgetLines(plainTheme, [titledJob("j-0001", now - 130_000, "PHP dev server for the login tests")], now, 80),
			["[-] Jobs · 1 running · 2m 10s", "└─ ▸ PHP dev server for the login tests · j-0001 · 2m 10s"],
		);
		assert.deepEqual(jobWidgetLines(plainTheme, [], now, 80), []);
	});

	void it("leaves the id out when the title would get under 12 cells beside it", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");
		const php = [titledJob("j-5e1f", now - 130_000, "PHP dev server for the login tests")];

		assert.equal(jobWidgetLines(plainTheme, php, now, 33)[1], "└─ ▸ PHP dev server for… · 2m 10s");
		assert.equal(jobWidgetLines(plainTheme, php, now, 35)[1], "└─ ▸ PHP dev ser… · j-5e1f · 2m 10s");
		assert.equal(
			jobWidgetLines(plainTheme, [titledJob("j-5e1f", now, "Build")], now, 24)[1],
			"└─ ▸ Build · j-5e1f · 0s",
		);
	});

	void it("shows an 80-character title whole when it fits, and cuts a wide one on a grapheme boundary, never inside a UTF-16 pair", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");
		const eighty = "Watch ".repeat(13) + "it";
		const wide = titledJob("j-0002", now, "\u{1F47E}".repeat(40));
		const [, whole, cut] = jobWidgetLines(plainTheme, [titledJob("j-0001", now, eighty), wide], now, 200);

		assert.equal(whole, `├─ ▸ ${eighty} · j-0001 · 0s`);
		assert.match(cut, /^└─ ▸ (\u{1F47E})+ · j-0002 · 0s$/u);
		const [, narrow] = jobWidgetLines(plainTheme, [wide], now, 40);

		assert.match(narrow, /^└─ ▸ (\u{1F47E})+… · j-0002 · 0s$/u, narrow);
		assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/.test(narrow), false, "no lone surrogate");
		assert.ok(visibleWidth(narrow) <= 40, narrow);
	});

	void it("shows the two newest running jobs, then one row that counts the rest, and keeps the count in the header", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");

		const jobs = Array.from({ length: 8 }, (_, index) =>
			titledJob(`j-000${index}`, now - (8 - index) * 1000, `Job ${index}`),
		);

		const lines = jobWidgetLines(plainTheme, jobs, now, 80);

		assert.equal(lines[0], "[-] Jobs · 8 running · 8s");
		assert.deepEqual(
			lines.slice(1, 3).map((line) => line.split(" · ")[1]),
			["j-0006", "j-0007"],
		);
		assert.equal(lines[3], "... (+6 more jobs — Ctrl+Alt+B to show all)");
		assert.equal(lines.length, 4);
	});

	void it("escapes control, direction and separator characters and lone surrogates in a title", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");
		const [, row] = jobWidgetLines(plainTheme, [titledJob("j-0001", now, "Dev \u202Eserver\u2028x\u001b[2J")], now, 80);

		assert.equal(row, "└─ ▸ Dev \\u202eserver\\u2028x\\u001b[2J · j-0001 · 0s");
		const [, lone] = jobWidgetLines(plainTheme, [titledJob("j-0001", now, "Dev \ud800 server")], now, 80);

		assert.equal(lone, "└─ ▸ Dev \\ud800 server · j-0001 · 0s");
	});

	void it("shows a running job above the editor and clears the widget once no job runs", async () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });

		installJobWidget(recorder.api, expandedPanels());
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
		const started = sleepJob(cwd);
		const last = () => ui.widgets.findLast((entry) => entry.key === "background-jobs");

		const shown = last();
		const lines = drawn(shown?.content, 60);

		assert.ok(
			lines.some((line) => line.includes(started.id) && line.includes(LONG_COMMAND)),
			lines.join("|"),
		);
		assert.ok(
			lines.every((line) => visibleWidth(line) <= 60 && line.startsWith(" ")),
			"padded like Pi's own widget lines",
		);
		assert.equal(shown?.options?.placement, "aboveEditor");
		stopJob(started.id);
		await started.ended;
		assert.equal(last()?.content, undefined, "the widget is cleared");
	});

	// WARNING: Pi moves a widget to the end of its list on each setWidget, so a panel set again each second swaps places with the agents panel.
	void it("sets the panel once while jobs run and redraws it in place each second", (t) => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });
		const sets = () => ui.widgets.filter((entry) => entry.key === "background-jobs");

		t.mock.timers.enable({ apis: ["setInterval"] });
		installJobWidget(recorder.api, expandedPanels());
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
		const first = sleepJob(cwd);
		const content = sets()[0]?.content;

		assert.ok(content !== undefined && !Array.isArray(content));
		const tui = new FixtureTui(80);
		const panel = content(tui, rendererTheme());
		sleepJob(cwd);
		t.mock.timers.tick(1000);
		t.mock.timers.tick(1000);

		assert.equal(sets().length, 1, "no second setWidget while a job runs");
		assert.ok(tui.renderRequests >= 3, `redrawn in place: ${tui.renderRequests}`);
		assert.match(panel.render(80).map(stripAnsi).join("|"), /Jobs · 2 running/);
		stopJob(first.id);
	});

	void it("draws no panel rows while the /jobs overlay is open, and draws them again once it closes", () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });

		installJobWidget(recorder.api, expandedPanels());
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
		sleepJob(cwd);
		const last = () => ui.widgets.findLast((entry) => entry.key === "background-jobs");

		assert.notDeepEqual(drawn(last()?.content, 60), []);
		const showPanel = hideJobPanel();

		assert.deepEqual(drawn(last()?.content, 60), []);
		showPanel();
		assert.notDeepEqual(drawn(last()?.content, 60), []);
	});

	void it("never lets a widget that cannot be drawn break a job's start or end: it reports the failure once", async () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi();
		const reported = mock.method(console, "error");

		try {
			installJobWidget(recorder.api, expandedPanels());
			recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
			const started = sleepJob(cwd);
			const later = sleepJob(cwd);

			assert.equal(findJob(started.id)?.state, "running", "the job started");
			assert.equal(findJob(later.id)?.state, "running", "a later job starts too");
			stopJob(started.id);
			await started.ended;
			assert.equal(reported.mock.callCount(), 1);
			assert.match(String(reported.mock.calls[0]?.arguments[0]), /background jobs widget could not be drawn/);
			assert.deepEqual(ui.widgets, []);
		} finally {
			reported.mock.restore();
		}
	});

	void it("clears the widget it showed when a later draw fails, and reports that failure once", async () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const theme = rendererTheme();
		let themeAvailable = true;

		const ui = recordingUi({
			get theme() {
				if (!themeAvailable) throw new Error("theme unavailable");

				return theme;
			},
		});

		const reported = mock.method(console, "error");
		const last = () => ui.widgets.findLast((entry) => entry.key === "background-jobs");

		try {
			installJobWidget(recorder.api, expandedPanels());
			recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
			const first = sleepJob(cwd);

			assert.ok(last()?.content, "the first job is shown");
			themeAvailable = false;
			const second = sleepJob(cwd);

			stopJob(first.id);
			stopJob(second.id);
			await Promise.all([first.ended, second.ended]);
			assert.equal(reported.mock.callCount(), 1);
			assert.equal(last()?.content, undefined, "no widget says a job runs");
		} finally {
			reported.mock.restore();
		}
	});

	void it("reports a panel that fails while Pi draws it once, through the same path, and clears it", async () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();

		const ui = recordingUi({
			theme: new ThrowingTheme(RENDERER_THEME_FOREGROUND, RENDERER_THEME_BACKGROUND, "truecolor"),
		});

		const reported = mock.method(console, "error");
		const last = () => ui.widgets.findLast((entry) => entry.key === "background-jobs");

		try {
			installJobWidget(recorder.api, expandedPanels());
			recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
			const running = sleepJob(cwd);
			const content = last()?.content;

			assert.ok(content !== undefined && !Array.isArray(content));
			const panel = content(new FixtureTui(80), rendererTheme());

			assert.deepEqual(panel.render(80), [], "a failed draw draws nothing and throws nothing");
			assert.deepEqual(panel.render(80), []);
			assert.equal(reported.mock.callCount(), 1);
			assert.match(String(reported.mock.calls[0]?.arguments[0]), /could not be drawn: theme draw failed/);
			assert.equal(last()?.content, undefined, "the panel is cleared");
			stopJob(running.id);
			await running.ended;
			assert.equal(reported.mock.callCount(), 1, "reported once");
		} finally {
			reported.mock.restore();
		}
	});

	void it("shows nothing in a session without a UI", () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });

		installJobWidget(recorder.api, expandedPanels());
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: false, ui }));
		const started = sleepJob(cwd);

		assert.equal(findJob(started.id)?.state, "running", "the job's start has notified the widget");
		assert.deepEqual(ui.widgets, []);
	});

	void it("ends each job row with [x] in fullscreen mode, its time kept beside the mark at 44 columns, and a click opens that job's stop", () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });
		const stopped: string[] = [];

		openJobStopWith((_ctx, id) => stopped.push(id));
		installJobWidget(recorder.api, expandedPanels());
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
		const first = sleepJob(cwd);
		const second = sleepJob(cwd);
		const content = ui.widgets.findLast((entry) => entry.key === "background-jobs")?.content;

		assert.ok(content !== undefined && !Array.isArray(content));
		const panel = content(new FixtureTui(44, 24, "fullscreen"), rendererTheme());
		const lines = panel.render(44).map(stripAnsi);

		assert.match(lines[1] ?? "", / · \d+s +\[x\]$/);
		assert.ok(lines.every((line) => visibleWidth(line) <= 43));
		const at = lines[2]?.indexOf("[x]") ?? -1;

		for (const row of [2, 1]) {
			panel.handleMouse?.({ ...click(row, "left", at), type: "press" });
			assert.deepEqual(panel.handleMouse?.(click(row, "left", at)), { handled: true });
		}

		assert.deepEqual(stopped, [second.id, first.id]);
		const regular = content(new FixtureTui(44), rendererTheme());

		assert.doesNotMatch(regular.render(44).join("\n"), /\[x\]/, "regular mode sends no clicks");
	});

	void it("draws only the header with the [+] mark when collapsed, the overflow row gone too", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");
		const jobs = Array.from({ length: 3 }, (_, index) => titledJob(`j-000${index}`, now - 1000, `Job ${index}`));

		assert.deepEqual(jobWidgetLines(plainTheme, jobs, now, 80, true), ["[+] Jobs · 3 running · 1s"]);
		assert.equal(jobWidgetLines(plainTheme, jobs, now, 80).length, 4, "expanded keeps its rows");
		assert.deepEqual(jobWidgetLines(plainTheme, [], now, 80, true), []);
	});

	void it("collapses and expands in place on a click on the header's [-] or [+] mark, keeps counting while collapsed, and ignores a click anywhere else", () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });
		const collapse = expandedPanels();
		const sets = () => ui.widgets.filter((entry) => entry.key === "background-jobs");

		installJobWidget(recorder.api, collapse);
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
		sleepJob(cwd);
		const content = sets()[0]?.content;

		assert.ok(content !== undefined && !Array.isArray(content));
		const tui = new FixtureTui(80);
		const panel = content(tui, rendererTheme());
		const text = () => panel.render(80).map(stripAnsi);

		const mark = () => Math.max(text()[0]?.lastIndexOf("[-]") ?? -1, text()[0]?.lastIndexOf("[+]") ?? -1);

		assert.equal(panel.handleMouse?.(click(1)), undefined, "a click on a job row is not handled");
		assert.equal(
			panel.handleMouse?.(click(0)),
			undefined,
			"a click on the header's text, off its mark, is not handled",
		);
		assert.equal(panel.handleMouse?.(click(0, "right", mark())), undefined, "a right click is not handled");
		assert.equal(collapse.isCollapsed("jobs"), false);
		const requests = tui.renderRequests;

		assert.deepEqual(panel.handleMouse?.(click(0, "left", mark() + 2)), { handled: true });
		assert.equal(collapse.isCollapsed("jobs"), true);
		assert.match(text().join("|"), /^ \[\+\] Jobs · 1 running · \d+s$/);
		assert.ok(tui.renderRequests > requests, "the toggle redraws");

		sleepJob(cwd);
		assert.match(text()[0] ?? "", /^ \[\+\] Jobs · 2 running · \d+s$/, "the live count while collapsed");

		panel.handleMouse?.(click(0, "left", mark()));
		assert.equal(text().length, 3, "expanded again: the header and both job rows");
		assert.equal(sets().length, 1, "no second setWidget, so the panel keeps its place");
		assert.deepEqual(ui.notifications, []);
	});
	void it("keeps the leading mark whole at a narrow width and cuts the header from its end", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");
		const jobs = [titledJob("j-0001", now - 1000, "Job")];
		const header = "[+] Jobs · 1 running · 1s";
		const fitted = (width: number) => `${header.slice(0, width - 1)}…`;

		assert.deepEqual(jobWidgetLines(plainTheme, jobs, now, 20, true), [fitted(20)]);
		assert.deepEqual(jobWidgetLines(plainTheme, jobs, now, 5, true), ["[+] …"]);
		assert.deepEqual(jobWidgetLines(plainTheme, jobs, now, header.length, true), [header]);
	});
	void it("keeps drawing and following the collapse toggle after a coordinator-only turn stop, which leaves the session running", () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });
		const collapse = expandedPanels();
		const sets = () => ui.widgets.filter((entry) => entry.key === "background-jobs");
		const ctx = extensionContext({ cwd, hasUI: true, ui });

		installJobWidget(recorder.api, collapse);
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);
		sleepJob(cwd);
		const content = sets()[0]?.content;
		assert.ok(content !== undefined && !Array.isArray(content));
		const tui = new FixtureTui(80);
		const panel = content(tui, rendererTheme());

		requestSubagentBatchStop();

		try {
			// WARNING: SAFETY: older Pi versions emit the coordinator-only session_shutdown without a reason, and the handlers accept that shape.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the legacy shape predates the required reason field.
			recorder.emit({ type: "session_shutdown" } as SessionShutdownEvent, ctx);
		} finally {
			resetSubagentBatchStopRequest();
		}

		const requests = tui.renderRequests;

		collapse.toggle("jobs", ui);
		assert.ok(tui.renderRequests > requests, "the toggle still redraws the panel");
		sleepJob(cwd);
		assert.match(
			panel.render(80).map(stripAnsi)[0] ?? "",
			/^ \[\+\] Jobs · 2 running · \d+s$/,
			"the panel follows new jobs",
		);
		assert.equal(sets().length, 1);
	});
});
