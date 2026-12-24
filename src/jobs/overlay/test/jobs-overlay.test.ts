import { visibleWidth } from "@earendil-works/pi-tui";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { jobGroups, ENDED_JOBS_SHOWN } from "../jobs-tree.ts";
import { stripAnsi } from "../../../../test/support/overlay-harness.ts";
import {
	harness,
	hasControlCharacters,
	withoutStyles,
	job,
	KEYS,
	logOf,
	NOW,
	owner,
	paste,
	settled,
} from "./jobs-overlay.fixture.ts";

const OLD = NOW - 5000;

// WARNING: the focused editor's cursor marker (an APC sequence Pi's TUI places the hardware cursor by) is the host's own, not job text.
const EDITOR_CURSOR = new RegExp(
	`${String.fromCharCode(27)}_pi:[^${String.fromCharCode(7, 27)}]*(?:${String.fromCharCode(7)}|${String.fromCharCode(27)}\\\\)`,
	"g",
);

void describe("/jobs overlay", () => {
	void it("lists this session first, running jobs newest first, then at most 5 ended ones, and leaves out finished members and members without jobs", () => {
		const own = [
			job("j-0001", "running", NOW - 9000),
			job("j-0002", "running", NOW - 1000),
			...Array.from({ length: 7 }, (_, index) => job(`j-10${index}0`, "exited", NOW - 50_000 + index * 1000)),
		];

		const groups = jobGroups(own, [
			{ owner: owner("api-builder", 1), running: true, jobs: [job("j-2000", "running", NOW, owner("api-builder", 1))] },
			{
				owner: owner("done-worker", 1),
				running: false,
				jobs: [job("j-3000", "running", NOW, owner("done-worker", 1))],
			},
			{ owner: owner("idle-worker", 1), running: true, jobs: [] },
		]);

		assert.deepEqual(
			groups.map((group) => (group.owner.kind === "own" ? "own" : group.owner.name)),
			["own", "api-builder"],
		);
		const ids = groups[0]?.jobs.map((listed) => listed.id);

		assert.deepEqual(ids?.slice(0, 2), ["j-0002", "j-0001"], "running first, newest first");
		assert.equal(ids?.length, 2 + ENDED_JOBS_SHOWN);
		assert.deepEqual(ids?.slice(2), ["j-1060", "j-1050", "j-1040", "j-1030", "j-1020"], "the newest ended ones");
	});

	void it("drills in below 100 columns and splits at 100 (DESIGN.md split-breakpoint), keeping the selection across a resize", () => {
		const view = harness({ own: [job("j-0001", "running", OLD), job("j-0002", "running", NOW - 1000)], columns: 100 });

		view.press(KEYS.down);
		const narrow = view.text(99);

		assert.doesNotMatch(narrow, /│/, "drill-in: the tree alone");
		assert.match(narrow, /Enter open/);
		const wide = view.text(100);

		assert.match(wide, /│.*Job j-0001/, "split: the job view follows the selection");
		assert.match(wide, /Enter full view/);
	});

	void it("offers k only on a running job of this session, and k on a subagent's job opens no stop sheet", () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			own: [job("j-0001", "running", OLD), job("j-0002", "exited", NOW - 9000)],
			members: [{ owner: builder, running: true, jobs: [job("j-0003", "running", NOW - 3000, builder)] }],
		});

		assert.match(view.text(), /k stop/, "own running job selected");
		view.press(KEYS.down);
		assert.doesNotMatch(view.text(), /k stop/, "ended job selected");
		view.press(KEYS.down);
		assert.doesNotMatch(view.text(), /k stop/, "a subagent's job selected");
		assert.match(view.text(), /m message/);
		view.press("k");
		assert.doesNotMatch(view.text(), /Stop Job/);
		view.press(KEYS.up, KEYS.up, "k");
		assert.match(view.text(), /Stop Job j-0001/);
		view.press(KEYS.enter);
		assert.deepEqual(view.stops, [{ id: "j-0001", reason: { by: "operator", wake: true } }]);
	});

	void it("sends the stop with Don't wake after Tab, and the typed note", () => {
		const view = harness({ own: [job("j-0001", "running", OLD)] });

		view.press("k");
		view.type("port clash");
		view.press(KEYS.tab, KEYS.enter);

		assert.deepEqual(view.stops, [{ id: "j-0001", reason: { by: "operator", wake: false, note: "port clash" } }]);
	});

	void it("closes the stop sheet with already ended when its job ends while it is open", () => {
		const view = harness({ own: [job("j-0001", "running", OLD)] });

		view.press("k");
		view.type("x");
		view.state.own = [job("j-0001", "exited", OLD)];
		view.signals()[0]?.jobs();

		assert.doesNotMatch(view.text(), /Stop Job/);
		assert.match(view.text(), /already ended/);
		view.press(KEYS.enter);
		assert.deepEqual(view.stops, []);
	});

	void it("shows a job someone else is stopping as stopping, offers no k, and closes its open stop sheet", () => {
		const view = harness({ own: [job("j-0001", "running", OLD)] });

		view.press("k");
		view.state.own = [{ ...job("j-0001", "running", OLD), stopping: true }];
		view.signals()[0]?.jobs();

		assert.match(view.text(), /already stopping/);
		view.press(KEYS.enter);
		view.advance(3000);
		assert.match(view.text(), /stopping…/);
		assert.doesNotMatch(view.text(), /k stop/);
		assert.deepEqual(view.stops, []);
	});

	void it("asks Pi's fullscreen mode for PgUp and PgDn while it is mounted (capturesViewportInput), so they page the log instead of the chat", () => {
		const view = harness({ own: [job("j-0001", "running", OLD)] });

		assert.equal(view.overlay.capturesViewportInput, true);
	});

	void it("cuts an untitled job's long command to 2 rows under a fixed head, so the log stays in view, and shows it whole with ctrl+o in the scrolling document", () => {
		const command = Array.from({ length: 100 }, (_, index) => `echo step-${index}`).join("\n");

		const view = harness({
			own: [{ ...job("j-0001", "running", OLD), title: undefined, command }],
			rows: 30,
			log: () => logOf([...Array.from({ length: 40 }, (_, index) => `row ${index}`), "LOG-END"]),
		});

		view.press(KEYS.enter);
		const opened = view.text();

		assert.match(opened, /LOG-END/, "the log is not buried under the command");
		assert.match(opened, /● live/);
		assert.match(opened, /ctrl\+o command/);
		assert.doesNotMatch(opened, /step-2\b/);
		view.press(KEYS.ctrlO);
		const seen = new Set<string>();

		for (let page = 0; page < 30 && !seen.has("LOG-END"); page++) {
			for (const row of view.text().split("\n")) seen.add(row.trim());
			view.press(KEYS.pageDown);
		}

		assert.ok(seen.has("echo step-99"), "the command's last line");
		assert.ok(seen.has("LOG-END"), "the log's end");
	});

	void it("collapses an expanded command when following resumes, with End or a scroll past the bottom, so the head and ● live come back", () => {
		const command = Array.from({ length: 80 }, (_, index) => `echo step-${index}`).join("\n");
		const view = harness({ own: [{ ...job("j-0001", "running", OLD), command }], rows: 30 });

		view.press(KEYS.enter, KEYS.ctrlO);
		assert.doesNotMatch(view.text(), /● live/);
		view.press(KEYS.end);
		const followed = view.text();

		assert.match(followed, /Job j-0001/);
		assert.match(followed, /● live/);
		assert.doesNotMatch(followed, /step-79/, "collapsed again");
		view.press(KEYS.ctrlO);

		for (let page = 0; page < 20 && !/two/.test(view.text()); page++) view.press(KEYS.pageDown);
		assert.match(view.text(), /echo step-79/, "the bottom page of the document");
		view.press(KEYS.pageDown);
		assert.match(view.text(), /Job j-0001[\s\S]*● live/);
	});

	void it("drops a late result whose sheet is no longer shown: a refusal never replaces the stop sheet's hints opened since", async () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			own: [job("j-0001", "running", OLD)],
			members: [{ owner: builder, running: true, jobs: [job("j-0002", "running", OLD, builder)] }],
		});

		view.press(KEYS.down, "m");
		view.type("old");
		view.press(KEYS.enter, KEYS.escape, KEYS.up, "k");
		view.type("new");
		view.sends[0]?.resolve({ kind: "error", text: "Not sent: busy" });
		await settled();
		const text = view.text();

		assert.doesNotMatch(text, /Not sent/);
		assert.match(text, /Enter stop/);
	});

	void it("drops the receipt of a message whose sheet was cancelled, and retires a shown result when the operator leaves its sheet", async () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			members: [{ owner: builder, running: true, jobs: [job("j-0002", "running", OLD, builder)] }],
		});

		view.press("m");
		view.type("one");
		view.press(KEYS.enter, KEYS.escape);
		view.sends[0]?.resolve({ kind: "sent", text: "Sent to api-builder" });
		await settled();
		assert.doesNotMatch(view.text(), /Sent to/);

		view.press("m");
		view.type("two");
		view.press(KEYS.enter);
		view.sends[1]?.resolve({ kind: "error", text: "Not sent: busy" });
		await settled();
		assert.match(view.text(), /Not sent: busy/, "shown on its own sheet");
		view.press(KEYS.escape);
		assert.doesNotMatch(view.text(), /Not sent: busy/, "gone with its sheet");
		assert.match(view.text(), /m message/);
	});

	void it("counts every line that arrives while paused, past the 64 KiB window, and says only new output when the count cannot be known", () => {
		const all = Array.from({ length: 50 }, (_, index) => `line ${String(index).padStart(4, "0")}`);
		const window = () => logOf(all.slice(-50), { from: (all.length - 50) * 10, earlier: all.length > 50 });
		let log = window();
		const view = harness({ own: [job("j-0001", "running", OLD)], log: () => log });

		view.press(KEYS.enter);
		view.lines();
		view.press(KEYS.up);
		view.lines();

		for (let step = 0; step < 600; step++) {
			all.push(`line ${String(all.length).padStart(4, "0")}`);
			log = window();
			view.signals()[0]?.output();
			view.lines();
		}

		assert.match(view.text(), /paused · 600 new/);
		const gap = all.length * 10 + 70_000;

		log = logOf(["late"], { from: gap, earlier: true });
		view.signals()[0]?.output();
		assert.match(view.text(), /paused · new output/);
		assert.doesNotMatch(view.text(), /\d+ new/);
	});

	void it("says new output, without a number, for a subagent's job read from its state file", () => {
		const builder = owner("api-builder", 1);
		let tail = Array.from({ length: 40 }, (_, index) => `row ${index}\n`).join("");

		const view = harness({
			members: [{ owner: builder, running: true, jobs: [job("j-0002", "running", OLD, builder)] }],
			log: () => ({
				kind: "lines",
				lines: tail.trim().split("\n"),
				ends: undefined,
				from: undefined,
				size: undefined,
				earlier: false,
			}),
		});

		view.press(KEYS.enter);
		view.lines();
		view.press(KEYS.up);
		view.lines();
		tail = `${tail}row 40\n`;
		view.advance(1000);

		assert.match(view.text(), /paused · new output/);
	});

	void it("shows why a job below an ended branch cannot be messaged when m is pressed, and does nothing for a stale member's job", () => {
		const orphan = owner("survivor", 2, "ended-parent", { viaRunning: false });
		const stale = owner("old-run", 1, "old-run", { lastKnown: "process 12 ended without recording its exit" });

		const view = harness({
			members: [
				{ owner: orphan, running: true, jobs: [job("j-0005", "running", OLD, orphan)] },
				{ owner: stale, running: true, jobs: [job("j-0006", "running", OLD, stale)] },
			],
		});

		view.press("m");
		assert.match(view.text(), /Not sent: ended-parent has ended, so no member on the\s+branch can pass it to/);
		assert.doesNotMatch(view.text(), /Message /);
		view.press(KEYS.down, "m");
		assert.doesNotMatch(view.text(), /Not sent|Message /);
	});

	void it("keeps a sheet's last rows, its Wake choice and its hints, on a terminal under 18 rows, dropping its leading blank and title first", () => {
		for (const rows of [16, 14]) {
			const view = harness({
				own: [job("j-0001", "running", OLD)],
				columns: 44,
				rows,
				log: () => logOf(Array.from({ length: 80 }, (_, index) => `row ${index}`)),
			});

			view.press(KEYS.enter, "k");
			const text = view.text(44);

			assert.match(text, /Wake the agent +Don't wake/, `${rows} rows`);
			assert.match(text, /Enter stop/, `${rows} rows`);
		}
	});

	void it("offers only Esc on a message sheet whose job has gone", () => {
		const builder = owner("api-builder", 1);
		const first = job("j-8c1e", "running", OLD, builder);

		const view = harness({
			members: [{ owner: builder, running: true, jobs: [first, job("j-0002", "running", NOW - 9000, builder)] }],
		});

		view.press("m");
		view.state.members = [{ owner: builder, running: true, jobs: [job("j-0002", "running", NOW - 9000, builder)] }];
		view.advance(1000);
		const text = view.text();

		assert.match(text, /Esc cancel/);
		assert.doesNotMatch(text, /Enter send/);
	});

	void it("keeps the job id whole on the message sheet at phone width and cuts the title instead", () => {
		const listed = { ...job("j-2561", "running", OLD), title: "Postgres for the migration tests with seed data" };
		const view = harness({ own: [listed], columns: 44 });

		view.press("m");

		assert.match(view.text(44), /Postgres for the.*… · j-2561/);
	});

	void it("hands a message what the log holds: its newest 20 lines, or whether it is empty, unreadable, or has no complete line in its last 64 KiB", () => {
		const many = Array.from({ length: 30 }, (_, index) => `l${index}`);

		const cases = [
			[logOf([]), { kind: "empty" }],
			[
				{ kind: "unavailable", reason: "EACCES" },
				{ kind: "unavailable", reason: "EACCES" },
			],
			[logOf([], { earlier: true, from: 70_000 }), { kind: "no-line" }],
			[logOf(many), { kind: "lines", lines: many.slice(-20) }],
		] as const;

		for (const [snapshot, evidence] of cases) {
			const view = harness({ own: [job("j-0001", "running", OLD)], log: () => snapshot });

			view.press("m");
			view.type("why?");
			view.press(KEYS.enter);
			assert.deepEqual(view.sends[0]?.evidence, evidence);
		}
	});

	void it("stops and sends the pasted text itself, never the editor's paste marker", async () => {
		const builder = owner("api-builder", 1);
		const pasted = "p".repeat(1100);

		const view = harness({
			own: [job("j-0001", "running", OLD)],
			members: [{ owner: builder, running: true, jobs: [job("j-0002", "running", OLD, builder)] }],
		});

		view.press(KEYS.down, "m", paste(pasted), KEYS.enter);
		assert.equal(view.sends[0]?.text, pasted, "the message");
		view.sends[0]?.resolve({ kind: "sent", text: "Sent to api-builder" });
		await settled();
		view.press(KEYS.up, "k", paste(pasted), KEYS.enter);
		assert.equal(view.stops[0]?.reason?.note, pasted, "the stop note");
	});

	void it("escapes direction controls and line separators in a draft before the editor paints it, and stops with the escaped note", () => {
		const view = harness({ own: [job("j-0001", "running", OLD)] });

		view.press("k", paste("a\u202eb\u2028c"), "\u2066");
		const frame = withoutStyles(view.lines().join("\n")).replace(EDITOR_CURSOR, "");

		assert.equal(hasControlCharacters(frame), false, frame);
		assert.match(frame, /a\\u202eb\\u2028c\\u2066/);
		view.press(KEYS.enter);
		assert.equal(view.stops[0]?.reason?.note, "a\\u202eb\\u2028c\\u2066");
	});

	void it("stops a job from an earlier build as a plain stop: the sheet shows no note and no Wake choice", () => {
		const view = harness({ own: [{ ...job("j-0001", "running", OLD), plainStop: true }] });

		view.press("k");
		const sheet = view.text();

		assert.match(sheet, /Stop Job j-0001/);
		assert.doesNotMatch(sheet, /Wake the agent|Don't wake|note for the agent|Tab toggle/);
		view.type("ignored");
		view.press(KEYS.enter);
		assert.deepEqual(view.stops, [{ id: "j-0001", reason: undefined }]);
	});

	void it("keeps a refused letter's text in its own sheet: a late refusal never writes into the stop sheet opened since", async () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			own: [job("j-0001", "running", OLD)],
			members: [{ owner: builder, running: true, jobs: [job("j-0002", "running", OLD, builder)] }],
		});

		view.press(KEYS.down, "m");
		view.type("old");
		view.press(KEYS.enter, KEYS.escape, KEYS.up, "k");
		view.type("new");
		view.sends[0]?.resolve({ kind: "error", text: "Not sent: busy" });
		await settled();
		view.press(KEYS.enter);

		assert.deepEqual(view.stops, [{ id: "j-0001", reason: { by: "operator", wake: true, note: "new" } }]);
	});

	void it("keeps a message sheet on its job when the job leaves the list, says it is gone, and explains on Enter without losing the draft", () => {
		const builder = owner("api-builder", 1);
		const first = job("j-8c1e", "running", OLD, builder);
		const second = job("j-0002", "running", NOW - 9000, builder);
		const view = harness({ members: [{ owner: builder, running: true, jobs: [first, second] }] });

		view.press("m");
		view.type("is it stuck?");
		view.state.members = [{ owner: builder, running: true, jobs: [second] }];
		view.advance(1000);
		const sheet = view.text();

		assert.match(sheet, /Job j-8c1e · j-8c1e · gone/);
		assert.match(sheet, /is it stuck\?/);
		view.press(KEYS.enter);
		assert.equal(view.sends.length, 0);
		assert.match(view.text(), /Not sent: j-8c1e left the list/);
		assert.match(view.text(), /is it stuck\?/, "the draft stays");
	});

	void it("cancels a pending receipt wait on close, ignores its late result and leaves no timer", async () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			members: [{ owner: builder, running: true, jobs: [job("j-0002", "running", OLD, builder)] }],
		});

		view.press("m");
		view.type("why?");
		view.press(KEYS.enter);
		view.press(KEYS.ctrlAltB);
		const renders = view.tui.renderRequests;

		assert.equal(view.sends[0]?.signal.aborted, true);
		view.sends[0]?.resolve({ kind: "queued", text: "Queued for api-builder" });
		await settled();
		assert.equal(view.tui.renderRequests, renders, "no render after close");
		assert.equal(view.timers.size, 0, "the tick and the result timer are gone");
		assert.equal(view.unsubscribed(), 1);
		assert.equal(view.doneCalls(), 1);
	});

	void it("refreshes subagents' jobs and logs on the 1 s tick only, and never re-reads a log for an editor key", () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			members: [{ owner: builder, running: true, jobs: [job("j-0002", "running", OLD, builder)] }],
		});

		view.press(KEYS.enter);
		view.lines();
		const afterOpen = view.reads.length;

		view.press("m");
		view.type("typing many keys");
		view.lines();
		assert.equal(view.reads.length, afterOpen, "no read for keys or repaints");
		view.advance(1000);
		view.lines();
		assert.equal(view.reads.length, afterOpen + 1, "one read per tick");
	});

	void it("re-reads its own job's log on an output signal, not on the tick", () => {
		const view = harness({ own: [job("j-0001", "running", OLD)] });

		view.press(KEYS.enter);
		view.lines();
		const afterOpen = view.reads.length;

		view.advance(3000);
		view.lines();
		assert.equal(view.reads.length, afterOpen);
		view.signals()[0]?.output();
		view.lines();
		assert.equal(view.reads.length, afterOpen + 1);
	});

	void it("freezes a paused log on its rows and counts the lines that arrive after; End resumes", () => {
		let log = logOf(Array.from({ length: 60 }, (_, index) => `line ${String(index).padStart(3, "0")}`));
		const view = harness({ own: [job("j-0001", "running", OLD)], log: () => log });

		view.press(KEYS.enter);
		view.lines();
		view.press(KEYS.up, KEYS.up);
		const paused = view.text();
		const firstRow = paused.split("\n").find((row) => row.includes("line "));

		log = logOf([...log.lines.slice(1), "line 060", "line 061"], { from: 9 });
		view.signals()[0]?.output();
		const later = view.text();

		assert.equal(
			later.split("\n").find((row) => row.includes("line ")),
			firstRow,
			"the view stays on its rows",
		);
		assert.match(later, /paused · 2 new/);
		view.press(KEYS.end);
		assert.match(view.text(), /line 061/);
		assert.match(view.text(), /● live/);
	});

	void it("shows on Home one dim row saying earlier lines are in the log file when the window does not reach the start", () => {
		const log = logOf(["late 1", "late 2", "late 3"], { earlier: true, from: 70_000 });
		const view = harness({ own: [job("j-0001", "exited", OLD)], log: () => log });

		view.press(KEYS.enter, KEYS.home);

		assert.match(view.text(), /earlier lines are in the log file *\n late 1/);
	});

	void it("shows the whole command with ctrl+o and scrolls command, rule and log as one document", () => {
		const command = Array.from({ length: 80 }, (_, index) => `echo step-${index}`).join("\n");
		const view = harness({ own: [{ ...job("j-0001", "running", OLD), command }], rows: 30 });

		view.press(KEYS.enter);
		assert.match(view.text(), /ctrl\+o command/);
		view.press(KEYS.ctrlO);

		for (let page = 0; page < 20 && !/two/.test(view.text()); page++) view.press(KEYS.pageDown);
		const end = view.text();

		assert.match(end, /echo step-79/);
		assert.match(end, /output/);
		assert.match(end, /two/);
	});

	void it("fits every hint row, the bottom rule and the stop sheet's Wake row in a 44x30 and a 60x40 terminal, leaving room for Pi's footer", () => {
		const long = Array.from({ length: 200 }, (_, index) => `tick ${index} lorem ipsum dolor sit amet`);

		for (const [columns, rows] of [
			[44, 30],
			[60, 40],
		] as const) {
			const command = "i=0; while true; do i=$((i+1)); echo tick $i lorem ipsum dolor sit amet; sleep 1; done";

			const view = harness({
				own: [{ ...job("j-0001", "running", OLD), command }],
				columns,
				rows,
				log: () => logOf(long),
			});

			view.press(KEYS.enter, "k");
			const frame = view.lines();
			const text = frame.map(stripAnsi);

			assert.ok(
				frame.length <= rows - 5,
				`${columns}x${rows}: ${frame.length} rows leave Pi's footer and transcript room`,
			);
			assert.match(text.join("\n"), /Wake the agent +Don't wake/);
			assert.match(text.join("\n"), /Enter stop  ·  Tab toggle  ·  Esc cancel/);
			assert.match(text.at(-1) ?? "", /^─+$/);
			assert.ok(frame.every((line) => visibleWidth(line) === columns));
		}
	});

	void it("sizes the body to its content: a short list draws no padding rows", () => {
		const view = harness({ own: [job("j-0001", "running", OLD)], rows: 60 });

		assert.equal(
			view.lines().length,
			2 + 1 + 2 + 1 + 1 + 1 + 1,
			"rule, title, blank, heading, job, blank, hints, rule",
		);
	});

	void it("never grows the frame for a long command at 44 and 50 columns", () => {
		for (const columns of [44, 50]) {
			const command = "x".repeat(400);

			const short = harness({
				own: [job("j-0001", "running", OLD)],
				columns,
				rows: 26,
				log: () => logOf(Array(100).fill("l")),
			});

			const longer = harness({
				own: [{ ...job("j-0001", "running", OLD), command }],
				columns,
				rows: 26,
				log: () => logOf(Array(100).fill("l")),
			});

			short.press(KEYS.enter);
			longer.press(KEYS.enter);
			assert.ok(longer.lines().length <= 26 - 5, `${columns}: ${longer.lines().length} rows`);
			assert.ok(short.lines().length <= 26 - 5);
		}
	});

	void it("cuts a long command with one ellipsis and keeps a column of right margin", () => {
		const command = "abcdefghij".repeat(30);
		const view = harness({ own: [{ ...job("j-0001", "running", OLD), command }], columns: 60 });

		view.press(KEYS.enter);

		const rows = view
			.text()
			.split("\n")
			.filter((row) => row.includes("abcdefghij"));

		assert.ok(
			rows.every((row) => !row.includes("……")),
			rows.join("\n"),
		);
		assert.ok(
			rows.every((row) => row.trimEnd().length <= 59),
			rows.join("\n"),
		);
	});

	void it("ignores PgUp and PgDn in the drill-in list: a job opened after them follows its log", () => {
		const view = harness({
			own: [job("j-0001", "running", OLD)],
			log: () => logOf(Array.from({ length: 80 }, (_, index) => `row ${index}`)),
		});

		view.press(KEYS.enter);
		view.lines();
		view.press(KEYS.escape, KEYS.pageUp, KEYS.pageUp, KEYS.enter);

		assert.match(view.text(), /● live/);
		assert.match(view.text(), /row 79/);
	});

	void it("leaves the newest log rows visible above an open sheet", () => {
		const view = harness({
			own: [job("j-0001", "running", OLD)],
			log: () => logOf(Array.from({ length: 80 }, (_, index) => `row ${index}`)),
		});

		view.press(KEYS.enter, "m");

		assert.match(view.text(), /row 79 *\n *\n Message this session/);
	});

	void it("says No background jobs. with only Esc in the hints when every job leaves while open", () => {
		const view = harness({ own: [job("j-0001", "running", OLD)] });

		view.state.own = [];
		view.signals()[0]?.jobs();
		const text = view.text();

		assert.match(text, /No background jobs\./);
		assert.match(text, /Esc close/);
		assert.doesNotMatch(text, /↑↓|running/);
	});

	void it("wraps a result line to two rows at phone width instead of cutting it", async () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			columns: 44,
			members: [{ owner: builder, running: true, jobs: [job("j-0002", "running", OLD, builder)] }],
		});

		view.press("m");
		view.type("hi");
		view.press(KEYS.enter);
		view.sends[0]?.resolve({ kind: "error", text: "Not sent: api-builder has 8 unread messages from you" });
		await settled();
		const text = view.text(44);

		assert.match(text, /Not sent: api-builder has 8 unread/);
		assert.match(text, /messages from you/);
	});

	void it("shows a stale member's running job as last known, not running, and offers no message for it", () => {
		const stale = owner("api-builder", 1, "api-builder", { lastKnown: "process 12 ended without recording its exit" });
		const view = harness({ members: [{ owner: stale, running: true, jobs: [job("j-0002", "running", OLD, stale)] }] });
		const list = view.text();

		assert.match(list, /api-builder · worker · last known/);
		assert.match(list, /\? Job j-0002 +\?/);
		assert.match(list, /0 running/);
		assert.doesNotMatch(list, /m message/);
		view.press(KEYS.enter);
		assert.match(view.text(), /j-0002 · process 12 ended without/);
		assert.match(view.text(), /output ─+ last known/);
	});

	void it("shows a running job's time limit after its elapsed time in the tree row and the job view's meta line, and a job without one as before", () => {
		const view = harness({
			own: [
				{ ...job("j-0001", "running", NOW - 34_000), timeLimitMs: 1_800_000 },
				job("j-0002", "running", NOW - 9000),
			],
		});

		const list = view.text();

		assert.match(list, /Job j-0001 +34s of 30m /);
		assert.match(list, /Job j-0002 +9s /);
		view.press(KEYS.down);
		view.press(KEYS.enter);
		assert.match(view.text(), /j-0001 · running 34s of 30m/);
	});

	void it("draws member paths, ids, commands, errors and log lines as plain text: no escape reaches the terminal", () => {
		const esc = "\u001b";
		const evil = owner(`api\rbuilder${esc}]0;owned\u0007`, 1);

		const listed = {
			...job(`j-00${esc}[2J`, "failed", OLD, evil),
			command: `echo ${esc}[31mred\u202e`,
			error: `boom${esc}[1A`,
			title: undefined,
		};

		const view = harness({
			members: [{ owner: evil, running: true, jobs: [listed] }],
			log: () => logOf([`out ${esc}]8;;http://x${esc}\\link\u009b2J\r`, "line\u2028separator\u2029paragraph"]),
		});

		view.press(KEYS.enter);

		const raw = view.lines().join("\n");
		const frame = withoutStyles(raw);

		assert.equal(raw.includes(`${esc}[31m`), false, "the command's own colour is gone");
		assert.equal(hasControlCharacters(frame), false, frame);
		assert.match(frame, /api\\rbuilder/);
	});
});
