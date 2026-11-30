import * as fc from "fast-check";
import { assert, describe, it } from "../../../test/support/index.ts";
import {
	theme,
	NOW,
	ESC,
	job,
	ended,
	plain,
	render,
	status,
	call,
	exitRenderer,
	exitOf,
	exitBody,
	toolRow,
	expandHints,
	assertShortHint,
	readable,
	assertRowsSafe,
	hintRows,
} from "../../../test/support/background-render.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	endedStopDisplay,
	listDisplay,
	startDisplay,
	statusDisplay,
	stoppingDisplay,
} from "../background-command-display.ts";
import { shownTitle } from "../job-title.ts";

function assertOneHint(rows: readonly string[], what: string) {
	assert.equal(expandHints(rows), 1, `one hint in ${what}: ${plain(rows).join("|")}`);
}

function flat(rows: readonly string[]) {
	return plain(rows).join(" ").replace(/\s+/g, " ");
}

const ID_THEN_NOTE = /\(j-[0-9a-f]{4}\) {2,}(?=\S)/u;

function noteColumns(rows: readonly string[]) {
	return plain(rows).flatMap((row) => {
		const match = ID_THEN_NOTE.exec(row);

		return match === null ? [] : [visibleWidth(row.slice(0, match.index + match[0].length))];
	});
}

function shownIds(rows: readonly string[]) {
	return [...new Set(flat(rows).match(/\(j-[0-9a-f]{4}\)/gu) ?? [])];
}

function hiddenCount(rows: readonly string[]) {
	const hint = hintRows(plain(rows))[0];

	return hint === undefined ? 0 : Number(/\d+/.exec(hint)?.[0]);
}

function listRow(title: string, width: number) {
	return plain(render({ display: listDisplay([job({ title })], NOW) }, "x", { width }))[0];
}

function listOf(width: number, expanded = false) {
	return plain(render({ display: listDisplay(LIST_JOBS, NOW) }, "x", { width, expanded }));
}

const LIST_JOBS = [
	job({ id: "j-5e1f", title: "PHP dev server for the login tests", command: "php -S localhost:8000 -t public" }),
	job({
		id: "j-f975",
		title: "Bundle watcher",
		command: "npm run watch",
		outputAt: undefined,
		startedAt: NOW - 12_000,
	}),
	ended({
		id: "j-07fe",
		title: "Unit tests after the retry fix",
		command: "npm test -- --reporter dot",
		exitCode: 1,
		startedAt: NOW - 3_720_000,
		endedAt: NOW - 3_000_000,
	}),
];

void describe("background_command operator view: job titles", () => {
	const TITLE = "PHP dev server";
	const COMMAND = "php -S localhost:8000 -t public";
	const NOTE = "running 2m 10s · last output 3s ago";

	void it("puts the title after Start job in the subject style, then the command inline as before", () => {
		const rows = call({ action: "start", title: TITLE, command: COMMAND, timeout: 60 }, 110);

		assert.equal(plain(rows)[0], `▸ Start job ${TITLE}  ${COMMAND} · time limit 1m 0s`);
		assert.ok(rows[0].includes(theme.fg("accent", theme.bold(TITLE))), "the title in bold accent");
		assert.equal(plain(call({ action: "start", title: "PHP d" }, 110))[0], "▸ Start job PHP d", "a title streaming in");
		assert.equal(
			plain(call({ action: "start", title: "two\nlines", command: "ls" }, 110))[0],
			"▸ Start job two\\nlines  ls",
		);
	});

	void it("names a status and a stop row by the title instead of the command, and shows the command once expanded", () => {
		const { details, text } = status(job({ title: TITLE, command: COMMAND }), ["hello"]);
		const collapsed = plain(render(details, text, { width: 110 }));

		assert.equal(collapsed[0], `  ⏵ ${TITLE}  ${NOTE}`);
		assert.equal(collapsed.join("\n").includes(COMMAND), false, "the command stays out of the collapsed row");
		const expanded = plain(render(details, text, { width: 110, expanded: true }));

		assert.equal(expanded[0], `  ⏵ ${TITLE}  ${NOTE}`);
		assert.equal(expanded.filter((row) => row.includes(COMMAND)).length, 1, expanded.join("|"));

		const stop = plain(
			render({ display: stoppingDisplay(job({ title: TITLE, command: COMMAND }), NOW) }, "x", { width: 110 }),
		);

		assert.equal(stop[0], `  ⏵ ${TITLE}  stopping · SIGTERM now, SIGKILL after 2s`);
		assertShortHint(
			toolRow({ action: "status", id: "j-1a2b" }, details, text, { width: 110 }),
			"a status row whose command only the expanded view shows",
		);
	});

	void it("lists each job as its title and its id in parentheses, with the command below once expanded", () => {
		const display = listDisplay([job({ title: TITLE, command: COMMAND }), ended({ id: "j-0000" })], NOW);
		const collapsed = plain(render({ display }, "x", { width: 110 }));

		assert.equal(collapsed[0], `  ⏵ ${TITLE} (j-1a2b)  ${NOTE}`);
		assert.match(collapsed[1] ?? "", /^ {2}✓ j-0000 {2}npm run build {2}exited 0/, "a job without a title as before");
		const expanded = plain(render({ display }, "x", { width: 110, expanded: true }));

		assert.equal(expanded[0], `  ⏵ ${TITLE} (j-1a2b)  ${NOTE}`);
		assert.ok(expanded[1]?.includes(COMMAND), expanded.join("|"));
	});

	void it("heads an exit box with the title and the id, then the command line", () => {
		const exit = exitOf(ended({ title: TITLE, command: COMMAND }), ["ok"]);
		const rows = plain(exitRenderer()(exit.details, exit.content, false, 110));

		assert.ok(
			rows.some((row) => row.startsWith(` ✓ ${TITLE} (j-1a2b) — exited 0 after 1m 10s`)),
			rows.join("|"),
		);
		assert.deepEqual(exitBody(rows), [` ${COMMAND}`]);
	});

	void it("gives a narrow row's width away in order: the note's later clauses, then the title down to 12 cells, then a wrap of the id and the note under the title", () => {
		const long = "Watch the whole monorepo and rebuild every package on change";
		const row = (width: number) => plain(render(status(job({ title: long }), []).details, "x", { width }));

		const list = (width: number) =>
			plain(render({ display: listDisplay([job({ title: long })], NOW) }, "x", { width }));

		assert.deepEqual(row(110).slice(0, 1), [`  ⏵ ${long}  ${NOTE}`]);

		assert.deepEqual(row(90).slice(0, 1), [`  ⏵ ${long}  running 2m 10s`]);
		assert.deepEqual(row(60).slice(0, 1), ["  ⏵ Watch the whole monorepo and rebuild…  running 2m 10s"]);
		assert.deepEqual(list(120).slice(0, 1), [`  ⏵ ${long} (j-1a2b)  ${NOTE}`]);
		assert.deepEqual(list(93).slice(0, 1), [`  ⏵ ${long} (j-1a2b)  running 2m 10s`]);
		assert.deepEqual(list(80).slice(0, 1), [
			"  ⏵ Watch the whole monorepo and rebuild every packa… (j-1a2b)  running 2m 10s",
		]);
		assert.deepEqual(list(60).slice(0, 1), ["  ⏵ Watch the whole monorepo and… (j-1a2b)  running 2m 10s"]);
		assert.deepEqual(list(36), ["  ⏵ Watch the whole monorepo and…", "    (j-1a2b)  running 2m 10s"]);
		assert.deepEqual(list(20), ["  ⏵ Watch the who…", "    (j-1a2b)", "    running 2m 10s"]);
	});

	void it("heads an exit box in one row when it fits, else the whole title on its own rows and the id and the outcome indented under it", () => {
		const long = "Watch the whole monorepo and rebuild every package on change";
		const exit = exitOf(ended({ title: long }), ["ok"]);

		const head = (width: number) =>
			plain(exitRenderer()(exit.details, exit.content, false, width)).filter((row) => row.trim() !== "");

		assert.equal(head(120)[0], ` ✓ ${long} (j-1a2b) — exited 0 after 1m 10s (ctrl+o to expand)`);
		assert.deepEqual(head(70).slice(0, 3), [
			` ✓ ${long}`,
			"   (j-1a2b) — exited 0 after 1m 10s",
			" (ctrl+o to expand)",
		]);
		assert.deepEqual(head(40).slice(0, 3), [
			" ✓ Watch the whole monorepo and rebuild",
			"   every package on change",
			"   (j-1a2b) — exited 0 after 1m 10s",
		]);
		const fix = exitOf(ended({ id: "j-07fe", title: "Unit tests after the retry fix", exitCode: 1 }), ["a", "b"]);

		assert.deepEqual(
			plain(exitRenderer()(fix.details, fix.content, false, 60))
				.filter((row) => row.trim() !== "")
				.slice(0, 2),
			[" ✗ Unit tests after the retry fix (ctrl+o to expand)", "   (j-07fe) — exited 1 after 1m 10s"],
			"the title is not cut to save a row; the short hint ends the title row",
		);
	});

	void it("leaves the time limit out of a collapsed start header when the title does not fit beside it, and Ctrl+O shows it", () => {
		const args = { action: "start", title: "PHP dev server for the login tests", command: COMMAND, timeout: 600 };

		assert.equal(plain(call(args, 40))[0], "▸ Start job PHP dev server for the logi…");
		assert.equal(plain(call(args, 60))[0], "▸ Start job PHP dev server for the login tests");
		assert.ok(flat(call(args, 60, true)).includes("time limit 10m 0s"));
		const short = { ...args, command: "true" };

		assert.equal(plain(call(short, 60))[0], "▸ Start job PHP dev server for the login tests  true");
		assert.ok(flat(call(short, 60, true)).includes("time limit 10m 0s"), "the expanded view keeps the limit");
		assert.deepEqual(plain(call(short, 40, true)), [
			"▸ Start job PHP dev server for the",
			"  login tests · time limit 10m 0s",
			"  true",
			"",
		]);
		assert.equal(plain(call(args, 80))[0], "▸ Start job PHP dev server for the login tests · time limit 10m 0s");
		assertOneHint(
			toolRow(args, { display: startDisplay(job({ title: args.title }), NOW) }, "x", { width: 60 }),
			"a start whose limit only Ctrl+O shows",
		);
	});

	void it("lays a list out once for all its rows: columns with whole notes, columns with first clauses, columns with cut titles, else every row stacked", () => {
		assert.deepEqual(listOf(110), [
			"  ⏵ PHP dev server for the login tests (j-5e1f)  running 2m 10s · last output 3s ago",
			"  ⏵ Bundle watcher (j-f975)                      running 12s · no output yet",
			"  ✗ Unit tests after the retry fix (j-07fe)      exited 1 after 12m 0s · ended 50m 0s ago",
		]);
		assert.deepEqual(listOf(80), [
			"  ⏵ PHP dev server for the login tests (j-5e1f)  running 2m 10s",
			"  ⏵ Bundle watcher (j-f975)                      running 12s",
			"  ✗ Unit tests after the retry fix (j-07fe)      exited 1 after 12m 0s",
		]);
		assert.deepEqual(listOf(80, true), [
			"  ⏵ PHP dev server for the login tests",
			"    (j-5e1f)  running 2m 10s · last output 3s ago",
			"    php -S localhost:8000 -t public",
			"  ⏵ Bundle watcher",
			"    (j-f975)  running 12s · no output yet",
			"    npm run watch",
			"  ✗ Unit tests after the retry fix",
			"    (j-07fe)  exited 1 after 12m 0s · ended 50m 0s ago",
			"    npm test -- --reporter dot",
		]);
		assert.deepEqual(listOf(60), [
			"  ⏵ PHP dev server for th… (j-5e1f)  running 2m 10s",
			"  ⏵ Bundle watcher (j-f975)          running 12s",
			"  ✗ Unit tests after the… (j-07fe)   exited 1 after 12m 0s",
		]);
		assert.deepEqual(listOf(44), [
			"  ⏵ PHP dev server for the login tests",
			"    (j-5e1f)  running 2m 10s",
			"  ⏵ Bundle watcher",
			"    (j-f975)  running 12s",
			"  ✗ Unit tests after the retry fix",
			"    (j-07fe)  exited 1 after 12m 0s",
		]);
	});

	void it("says only 'failed to start' in a collapsed list row; the expanded row and the status of the job keep the reason", () => {
		const failed = job({
			id: "j-dead",
			title: "Database migration dry run",
			state: "failed",
			error: "spawn /opt/tools/migrate ENOENT: no such file or directory",
			endedAt: NOW - 1000,
		});

		const display = listDisplay([LIST_JOBS[0], failed], NOW);

		assert.deepEqual(plain(render({ display }, "x", { width: 110 })), [
			"  ⏵ PHP dev server for the login tests (j-5e1f)  running 2m 10s · last output 3s ago",
			"  ✗ Database migration dry run (j-dead)          failed to start",
		]);
		assert.ok(flat(render({ display }, "x", { width: 110, expanded: true })).includes("migrate ENOENT"));
		const alone = { display: statusDisplay(failed, { lines: [], more: false }, NOW) };

		assert.ok(flat(render(alone, "x", { width: 110 })).includes("migrate ENOENT"));
	});

	void it("keeps the newest whole list entries that fit in 10 rows at the width, and counts the jobs left out", () => {
		const jobs = Array.from({ length: 12 }, (_, index) =>
			job({ id: `j-${(0x1000 + index).toString(16)}`, title: `Watcher number ${index}` }),
		);

		const rows = plain(render({ display: listDisplay(jobs, NOW) }, "x", { width: 24 }));
		const body = rows.filter((row) => hintRows([row]).length === 0);

		assert.ok(body.length <= 10, rows.join("\n"));
		assert.deepEqual(shownIds(rows), ["(j-1009)", "(j-100a)", "(j-100b)"], rows.join("\n"));
		assert.equal(hiddenCount(rows), 9, rows.join("\n"));
	});

	void it("draws a title that fits exactly as it is, and cuts one that does not on a grapheme with an ellipsis", () => {
		assert.equal(listRow("A\u00a0", 110), `  ⏵ A\u00a0 (j-1a2b)  ${NOTE}`);
		assert.equal(listRow("A …", 110), `  ⏵ A … (j-1a2b)  ${NOTE}`);
		assert.equal(listRow("Build 🇨🇦🇨🇦🇨🇦🇨🇦🇨🇦🇨🇦🇨🇦🇨🇦🇨🇦🇨🇦 bundle", 44), "  ⏵ Build 🇨🇦🇨🇦🇨🇦… (j-1a2b)  running 2m 10s");
	});

	void it("wraps an expanded single row under its title, never under the icon or at column 0", () => {
		const { details, text } = status(job({ title: "PHP dev server for the login tests" }), ["x"]);

		assert.deepEqual(plain(render(details, text, { width: 64, expanded: true })).slice(0, 2), [
			"  ⏵ PHP dev server for the login tests",
			"    running 2m 10s · last output 3s ago",
		]);
		const stop = { display: stoppingDisplay(job({ title: "PHP dev server for the login tests" }), NOW) };

		assert.deepEqual(plain(render(stop, "x", { width: 50, expanded: true })).slice(0, 3), [
			"  ⏵ PHP dev server for the login tests",
			"    stopping · SIGTERM now, SIGKILL after 2s",
			"    npm run build",
		]);
	});

	void it("fits every titled row at any width, whatever the title holds, never cuts the id or the outcome, lines up every list collapsed and expanded, keeps a list to 10 rows of whole entries, and hints exactly when Ctrl+O shows more", () => {
		const unit = fc.constantFrom("a", " ", "漢", "👾", "🇨🇦", "e\u0301", "\t", "\n", `${ESC}[31m`, "\u0007", "-");
		const text = fc.string({ unit, maxLength: 80 });

		fc.assert(
			fc.property(fc.integer({ min: 20, max: 200 }), text, text, (width, title, command) => {
				const running = job({ title, command });
				const exit = exitOf(ended({ title, command }), ["ok"]);
				const { details, text: said } = status(running, ["ok"]);

				const stopped = ended({
					title,
					command,
					leftovers: { kind: "processes", members: [{ pid: 4243, startedAt: 1 }] },
				});

				const blocks: Array<(isOpen: boolean) => readonly string[]> = [
					(isOpen) => toolRow({ action: "status", id: "j-1a2b" }, details, said, { width, expanded: isOpen }),
					(isOpen) =>
						toolRow({ action: "status" }, { display: listDisplay([running, ended({ title })], NOW) }, "x", {
							width,
							expanded: isOpen,
						}),
					(isOpen) =>
						toolRow({ action: "start", title, command }, { display: startDisplay(running, NOW) }, "x", {
							width,
							expanded: isOpen,
						}),
					(isOpen) =>
						toolRow(
							{ action: "stop", id: "j-1a2b" },
							{ display: endedStopDisplay(stopped, stopped.leftovers, "signaled", NOW) },
							"x",
							{ width, expanded: isOpen },
						),
					(isOpen) => exitRenderer()(exit.details, exit.content, isOpen, width),
					(isOpen) =>
						toolRow(
							{ action: "status" },
							{ display: listDisplay([running, job({ id: "j-2b3c", title: `${title} more` })], NOW) },
							"x",
							{ width, expanded: isOpen },
						),
				];

				const shownTitled = shownTitle(title) !== "";

				if (shownTitled) {
					const listed = blocks[1](false);
					const exitShut = blocks[4](false);

					assert.equal(flat(listed).split("(j-1a2b)").length, 3, `both ids whole: ${plain(listed).join("|")}`);
					assert.ok(flat(listed).includes("running 2m 10s"), `the running outcome whole: ${plain(listed).join("|")}`);
					assert.ok(
						flat(listed).includes("exited 0 after 1m 10s"),
						`the ended outcome whole: ${plain(listed).join("|")}`,
					);
					assert.ok(
						flat(exitShut).includes("— exited 0 after 1m 10s"),
						`the exit outcome whole: ${plain(exitShut).join("|")}`,
					);
					assert.ok(flat(exitShut).includes("(j-1a2b)"), `the exit id whole: ${plain(exitShut).join("|")}`);

					for (const isOpen of [false, true]) {
						for (const list of [blocks[1](isOpen), blocks[5](isOpen)]) {
							assert.ok(
								new Set(noteColumns(list)).size <= 1,
								`notes line up (expanded ${isOpen}): ${plain(list).join("|")}`,
							);
						}

						const opened = blocks[1](isOpen);

						assert.ok(flat(opened).includes("running 2m 10s"), `the outcome whole: ${plain(opened).join("|")}`);
						assert.equal(flat(opened).split("(j-1a2b)").length, 3, `both ids whole: ${plain(opened).join("|")}`);
					}

					const many = Array.from({ length: 12 }, (_, index) =>
						job({ id: `j-${(0x1000 + index).toString(16)}`, title }),
					);

					const crowd = toolRow({ action: "status" }, { display: listDisplay(many, NOW) }, "x", { width });
					const ids = shownIds(crowd);
					const body = plain(crowd).filter((row) => row.trim() !== "" && hintRows([row]).length === 0);

					assert.ok(body.length <= 11, `10 rows of entries under the header: ${plain(crowd).join("|")}`);
					assert.equal(ids.length + hiddenCount(crowd), 12, `every job shown or counted: ${plain(crowd).join("|")}`);
					assert.deepEqual(
						ids,
						many.slice(-ids.length).map((entry) => `(${entry.id})`),
						`the newest: ${plain(crowd).join("|")}`,
					);
					assert.equal(new Set(noteColumns(crowd)).size <= 1, true, `one note column: ${plain(crowd).join("|")}`);
				}

				for (const block of blocks) {
					const [shut, open] = [block(false), block(true)];

					assertRowsSafe(shut, width);
					assertRowsSafe(open, width);
					assert.equal(expandHints(open), 0, `no hint expanded: ${plain(open).join("|")}`);
					const hides = readable(shut).join("\n") !== readable(open).join("\n");

					assert.equal(expandHints(shut), hides ? 1 : 0, `hides ${hides}: ${plain(shut).join("|")}`);
				}
			}),
			{ numRuns: 60 },
		);
	});
});
