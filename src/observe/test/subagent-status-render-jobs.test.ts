import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import * as fc from "fast-check";
import { stripAnsi } from "../../../test/support/overlay-harness.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../test/support/theme.ts";
import type { DisplayJob } from "../../jobs/command/job-row-paint.ts";
import type { StatusDetails, StatusDisplay } from "../subagent-status-display.ts";
import { PREVIEW_LINES } from "../../text/preview-rows.ts";
import { renderStatusCall, renderStatusResult } from "../subagent-status-render.ts";
import type { StatusParams } from "../subagent-status-request.ts";
import { displayCallFromText } from "../subagent-status-display-build.ts";

const theme = rendererTheme();

function render(
	display: StatusDisplay,
	expanded = false,
	args: StatusParams = { who: "builder" },
	width = 120,
	plain = false,
) {
	const calls: Array<{ code: string; language: string }> = [];

	const highlight = (code: string, language: string) => {
		calls.push({ code, language });

		return code.split("\n").map((line) => (plain ? line : `<${language}>${line}`));
	};

	const result: AgentToolResult<StatusDetails | undefined> = {
		content: [{ type: "text", text: "Observation data from the pi-subagents runtime at 12:00:00 UTC.\nagent text" }],
		details: { view: "x", display },
	};

	const component = renderStatusResult(result, { expanded }, theme, { ...RENDER_KEY_HINTS, args }, highlight);
	const raw = component.render(width).join("\n");

	return {
		raw,
		lines: stripAnsi(raw)
			.split("\n")
			.map((line) => line.trimEnd()),
		calls,
	};
}

const output = Array.from({ length: 14 }, (_, n) => `compiling ${n + 1}`);

const runningJob: DisplayJob = {
	id: "j-3f2a",
	state: "running",
	call: { tool: "job", code: "npm run build", language: "bash" },
	note: "running 112m 0s · last output 3s ago",
	output,
};

const finishedJob: DisplayJob = {
	id: "j-1a0d",
	state: "error",
	call: { tool: "job", code: "npm run lint &&\nnpm run typecheck", language: "bash" },
	note: "exited 1 after 12s · ended 1m 0s ago",
};

function summary(jobs: DisplayJob[]) {
	return {
		kind: "summary",
		name: "builder",
		state: "ok",
		headline: "idle 5m 0s · job j-3f2a running 112m 0s · last output 3s ago",
		facts: "2h 0m total · 3 turns · 5 tool calls",
		jobs,
	} satisfies StatusDisplay;
}

void describe("subagent_status user view: background jobs", () => {
	void it("shows each job as a row with its icon, its command highlighted as bash and its state, after the call", () => {
		const { lines } = render(summary([runningJob, finishedJob]));

		assert.equal(lines[0], "  ✓ idle 5m 0s · job j-3f2a running 112m 0s · last output 3s ago");
		assert.ok(
			lines.some((line) =>
				/^ {2}⏵ job j-3f2a {2}<bash>npm run build {2}running 112m 0s · last output 3s ago$/.test(line),
			),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((line) =>
				/^ {2}✗ job j-1a0d {2}<bash>npm run lint && … {2}exited 1 after 12s · ended 1m 0s ago$/.test(line),
			),
			lines.join("\n"),
		);
		assert.ok(
			lines.indexOf("  2h 0m total · 3 turns · 5 tool calls") > lines.findIndex((line) => line.includes("j-1a0d")),
			"jobs come before the facts",
		);
	});

	void it("keeps a job's row on one line at 100 and 160 columns, cutting the command, never the state", () => {
		const long: DisplayJob = {
			...runningJob,
			call: {
				tool: "job",
				code: "npm run build:release -- --target linux-x64 --sourcemaps --verbose",
				language: "bash",
			},
		};

		for (const width of [98, 158]) {
			const { lines } = render(summary([long]), false, { who: "builder" }, width, true);
			const row = lines.find((line) => line.includes("⏵ job j-3f2a")) ?? "";

			assert.ok(row.endsWith("running 112m 0s · last output 3s ago"), `${width}: ${row}`);
			assert.ok(row.includes("  npm run build"), `${width}: ${row}`);
		}
	});

	void it("previews the last lines of a running job's output within the block's rows and shows all of it after Ctrl+O", () => {
		const collapsed = render(summary([runningJob])).lines;
		const shown = collapsed.filter((line) => /compiling \d+$/.test(line)).length;

		assert.ok(
			collapsed.some((line) => /ctrl\+o to expand/.test(line)),
			collapsed.join("\n"),
		);
		assert.ok(shown >= 1 && shown < output.length, collapsed.join("\n"));
		assert.ok(collapsed.some((line) => line.endsWith("compiling 14")));
		assert.ok(!collapsed.some((line) => line.endsWith("compiling 1")));

		const expanded = render(summary([runningJob]), true).lines;
		assert.equal(expanded.filter((line) => /compiling \d+$/.test(line)).length, output.length);
	});

	void it("bounds the whole collapsed summary to the preview rows with one expand hint, and draws no row for empty arguments (live status finding 5)", () => {
		const display: StatusDisplay = {
			...summary([runningJob, finishedJob, { ...finishedJob, id: "j-0b0b" }]),
			state: "running",
			headline: "#7 hold_step running 2s · no output yet",
			call: displayCallFromText("hold_step", "{}"),
			output: { lines: ["so far 1", "so far 2"] },
			reply: "Waiting in hold_step.",
		};

		for (const width of [60, 120]) {
			const { lines } = render(display, false, { who: "builder" }, width);
			const body = lines.filter((line) => line !== "");

			assert.ok(body.length <= PREVIEW_LINES, `width ${width}: ${body.length} rows\n${body.join("\n")}`);
			assert.equal(body.filter((line) => /ctrl\+o to expand/.test(line)).length, 1, body.join("\n"));
			assert.ok(
				body.some((line) => line.includes("2h 0m total")),
				"the facts stay visible",
			);
			assert.ok(
				body.some((line) => line.includes("compiling 14")),
				"the newest job output stays visible",
			);
			assert.ok(!body.some((line) => line.trim() === "{}"), body.join("\n"));
		}

		const expanded = render(display, true).lines;
		assert.equal(expanded.filter((line) => /compiling \d+$/.test(line)).length, output.length);
		assert.ok(!expanded.some((line) => line.trim() === "{}"), expanded.join("\n"));
	});

	void it("shows a multi-line command in full after Ctrl+O and highlights only what is shown", () => {
		const collapsed = render(summary([finishedJob]));

		assert.deepEqual(collapsed.calls, [{ code: "npm run lint && …", language: "bash" }]);

		const expanded = render(summary([finishedJob]), true);
		assert.ok(expanded.lines.includes("    <bash>npm run typecheck"), expanded.lines.join("\n"));
	});

	void it("names a titled job by its title and id, and shows its command after Ctrl+O", () => {
		const titled: DisplayJob = { ...runningJob, title: "Production build", output: undefined };
		const collapsed = render(summary([titled])).lines;

		assert.ok(
			collapsed.includes("  ⏵ Production build (j-3f2a)  running 112m 0s · last output 3s ago"),
			collapsed.join("\n"),
		);
		assert.equal(collapsed.join("\n").includes("npm run build"), false, "the command waits for Ctrl+O");
		const expanded = render(summary([titled]), true).lines;

		assert.ok(
			expanded.includes("  ⏵ Production build (j-3f2a)  running 112m 0s · last output 3s ago"),
			expanded.join("\n"),
		);
		assert.ok(expanded.includes("    <bash>npm run build"), expanded.join("\n"));
		const hostile = render(summary([{ ...titled, title: "a\u001b]52;c;eA==\u0007\nb" }]), true).raw;

		assert.ok(
			!hostile.includes("\u001b]52") && !hostile.includes("\u0007"),
			"no escape from a title reaches the terminal",
		);
	});

	void it("routes job commands and output through the untrusted-text helper: no terminal escape survives", () => {
		const hostile: DisplayJob = {
			...runningJob,
			call: { tool: "job", code: "echo \u001b]52;c;cHduZWQ=\u0007", language: "bash" },
			output: ["\u001b]52;c;cHduZWQ=\u0007 copied"],
		};

		const { raw } = render(summary([hostile]), true);

		assert.ok(!raw.includes("\u001b]52"), "no OSC 52 sequence reaches the terminal");
		assert.ok(!raw.includes("\u0007"));
	});

	void it("opens a job with its command as bash and the end of its log, 10 lines before Ctrl+O", () => {
		const log = Array.from({ length: 25 }, (_, n) => `log ${n + 1}`);

		const display: StatusDisplay = {
			kind: "open",
			name: "builder",
			step: {
				number: "j-3f2a",
				depth: 0,
				call: { tool: "job j-3f2a", code: "npm run build", language: "bash" },
				state: "running",
				note: "running 2m 0s",
			},
			code: { tool: "job j-3f2a", code: "npm run build", language: "bash" },
			output: { lines: log, tail: true },
		};

		const { lines } = render(display, false, { who: "builder", open: "j-3f2a" });

		assert.match(lines[0], /^ {2}job j-3f2a {2}<bash>npm run build {2}⏵ running 2m 0s · 25 lines$/);
		assert.ok(lines.some((line) => /\.\.\. \(15 earlier lines, ctrl\+o to expand\)/.test(line)));
		assert.equal(lines.at(-1), "  log 25");
		assert.ok(!lines.includes("  log 15"));
	});

	void it("shows a job's whole title after Ctrl+O at any width, and hints Ctrl+O for a quiet titled job whose command only the expanded view shows", () => {
		const title = "Production build of the web bundle for staging";
		const quiet: DisplayJob = { ...finishedJob, call: { tool: "job", code: "npm run build", language: "bash" }, title };

		for (const width of [40, 60, 120]) {
			const open = render(summary([quiet]), true, { who: "builder" }, width, true);
			const shut = render(summary([quiet]), false, { who: "builder" }, width, true);

			assert.ok(open.lines.join(" ").replace(/\s+/g, " ").includes(title), open.lines.join("|"));
			assert.ok(
				open.lines.some((line) => line.trim() === "npm run build"),
				open.lines.join("|"),
			);
			assert.equal(open.lines.join("\n").includes("ctrl+o"), false);
			assert.equal(shut.lines.join("\n").split("ctrl+o").length - 1, 1, shut.lines.join("|"));
			assert.equal(shut.lines.join("\n").includes("npm run build"), false);
		}
	});

	void it("heads an opened job with its title, leaves the id to the call header, and puts its command below", () => {
		const call = { tool: "job j-3f2a", code: "npm run build", language: "bash" };

		const display: StatusDisplay = {
			kind: "open",
			name: "builder",
			title: "Production build of the web bundle",
			step: { number: "j-3f2a", depth: 0, call, state: "running", note: "running 2m 0s" },
			code: call,
			output: { lines: ["log 1"], tail: true, total: 25 },
		};

		const { lines } = render(display, false, { who: "builder", open: "j-3f2a" });

		assert.equal(lines[0], "  Production build of the web bundle  ⏵ running 2m 0s · 25 lines");
		assert.equal(lines[1], "  <bash>npm run build");
	});

	void it("hides whole job entries in a collapsed summary, keeps it to the preview rows hint included, and counts in its hint the rows Ctrl+O adds", () => {
		const word = fc.constantFrom("build", "watch", "漢字", "👾", "the", "monorepo", "e\u0301");
		const suffix = fc.array(word, { maxLength: 12 }).map((words) => words.join(" "));

		fc.assert(
			fc.property(
				fc.integer({ min: 20, max: 200 }),
				fc.array(fc.tuple(suffix, fc.integer({ min: 0, max: 4 }), fc.boolean()), { minLength: 1, maxLength: 4 }),
				(width, specs) => {
					const jobs = specs.map(
						([rest, lines, command], index) =>
							({
								id: `j-000${index + 1}`,
								title: `Job${index + 1} ${rest}`.trim(),
								state: "running",
								call: { tool: "job", code: command ? "npm run build" : "", language: "bash" },
								note: `running ${index + 1}m 0s · last output 3s ago`,
								output: Array.from({ length: lines }, (_, line) => `out ${line}`),
							}) satisfies DisplayJob,
					);

					const shut = render(summary(jobs), false, { who: "builder" }, width, true).lines;
					const open = render(summary(jobs), true, { who: "builder" }, width, true).lines;
					const text = shut.join(" ").replace(/\s+/g, " ");

					assert.ok(shut.length <= PREVIEW_LINES, `at most ${PREVIEW_LINES} rows: ${shut.join("|")}`);

					jobs.forEach((job, index) => {
						if (!text.includes(`Job${index + 1}`)) return;
						assert.ok(text.includes(`(${job.id})`), `a shown entry keeps its id: ${shut.join("|")}`);
						assert.ok(text.includes(`running ${index + 1}m 0s`), `and its outcome: ${shut.join("|")}`);
					});
					const at = shut.findIndex((line) => line.startsWith("  ... ("));

					if (at === -1) {
						assert.equal(shut.length, open.length, `no hint only when nothing is hidden: ${shut.join("|")}`);

						return;
					}

					const height = shut.slice(at).findIndex((line) => line.includes("expand)")) + 1;
					const count = Number(/\.\.\. \((\d+)\s+more\s+lines?/.exec(shut.slice(at, at + height).join(" "))?.[1]);

					assert.equal(
						count,
						open.length - (shut.length - height),
						`the hint counts the added rows: ${shut.join("|")}`,
					);
				},
			),
			{ numRuns: 80 },
		);
	});

	void it("names an opened job in the header", () => {
		const header = stripAnsi(
			renderStatusCall({ who: "builder", open: "j-3f2a" }, theme).render(120).join("\n"),
		).trimEnd();

		assert.equal(header, "▸ Status builder · open job j-3f2a");
	});
});
