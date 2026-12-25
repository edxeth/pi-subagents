// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { job, NOW, plain, render } from "../support/background-render.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../support/theme.ts";
import { listDisplay } from "../../src/jobs/command/background-command-display.ts";
import type { DisplayJob } from "../../src/jobs/command/job-row-paint.ts";
import type { StatusDetails } from "../../src/observe/subagent-status-display.ts";
import { renderStatusResult } from "../../src/observe/subagent-status-render.ts";

let checks: { jobRowIds: (screen: string) => string[] };

checks = await import(`../../scripts/live-status-checks.mjs?ts=${Date.now()}`);

const { jobRowIds } = checks;

const LISTED = [
	job({ id: "j-0000", title: "Compare (j-beef) results", command: "diff a b" }),
	job({ id: "j-5e1f", title: "PHP dev server for the login tests", command: "php -S localhost:8000" }),
	job({ id: "j-0bd1", command: "npm run dev" }),
];

const OBSERVED: DisplayJob[] = [
	{
		id: "j-3f2a",
		title: "Production build of the (j-beef) web bundle",
		state: "running",
		call: { tool: "job", code: "npm run build", language: "bash" },
		note: "running 2m 0s · last output 3s ago",
	},
	{
		id: "j-1a0d",
		state: "error",
		call: { tool: "job", code: "npm run lint", language: "bash" },
		note: "exited 1 after 12s · ended 1m 0s ago",
	},
];

function summaryScreen(width: number, expanded: boolean) {
	const result: AgentToolResult<StatusDetails | undefined> = {
		content: [{ type: "text", text: "x" }],
		details: {
			view: "x",
			display: {
				kind: "summary",
				name: "builder",
				state: "ok",
				headline: "idle 5m 0s · 1 job running",
				facts: "",
				jobs: OBSERVED,
			},
		},
	};

	return renderStatusResult(
		result,
		{ expanded },
		rendererTheme(),
		{ ...RENDER_KEY_HINTS, args: { who: "builder" } },
		(code) => code.split("\n"),
	)
		.render(width)
		.join("\n");
}

void describe("live status oracle: job rows on the screen", () => {
	void it("reads the id before a row's note or on the indented row under a stacked title, at 40 and 110 columns", () => {
		for (const width of [40, 110]) {
			for (const expanded of [false, true]) {
				const list = plain(render({ display: listDisplay(LISTED, NOW) }, "x", { width, expanded })).join("\n");

				assert.deepEqual(jobRowIds(list), ["j-0000", "j-5e1f", "j-0bd1"], `list ${width} ${expanded}:\n${list}`);
				const summary = plain(summaryScreen(width, expanded).split("\n")).join("\n");

				assert.deepEqual(jobRowIds(summary), ["j-3f2a", "j-1a0d"], `summary ${width} ${expanded}:\n${summary}`);
			}
		}
	});

	void it("reads no job row from prose that only names an id", () => {
		const prose = [
			"The parent said: see (j-beef) for details.",
			"  ⏵ Compare notes in (j-beef)",
			"  job j-beef was mentioned here",
			"    (j-beef)  running 2m 0s",
		].join("\n");

		assert.deepEqual(jobRowIds(prose), []);
	});
});
