import type { ChildJob } from "../../../child-state/child-state-sidecar.ts";
import { compileSearch } from "../../../observe/history/search-pattern.ts";
import { renderStatusResult } from "../../../observe/subagent-status-render.ts";
import { openJobPage } from "../child-job-open.ts";
import { summaryDisplay } from "../../../observe/child-observation.ts";
import type { ObservedChild } from "../../../observe/child-state-health.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { childStateFixture, OBSERVATION_T0, writeChildJobLog } from "../../../../test/support/observation-sessions.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../../test/support/theme.ts";

const SESSION = "/tmp/sessions/2026-11-29T10-00-00-000Z_builder.jsonl";

function jobWithLog(text: string, overrides: Partial<ChildJob> = {}) {
	const logPath = writeChildJobLog(SESSION, "j-3f2a", text);

	return {
		id: "j-3f2a",
		command: "npm run build",
		state: "running",
		startedAt: 0,
		logPath,
		...overrides,
	} satisfies ChildJob;
}

async function open(job: ChildJob, search?: string) {
	const compiled = search === undefined ? undefined : compileSearch(search);

	if (compiled?.kind === "error") throw new Error(compiled.message);

	const result = await openJobPage(
		{ who: "abc", label: "builder [abc]", name: "builder", sessionFile: SESSION, jobs: [job], now: 10_000 },
		{ number: job.id, cursor: undefined, pattern: compiled?.pattern, context: 0 },
		16_384,
		{},
	);

	if (result.kind === "error") throw new Error(result.message);

	return result;
}

void describe("an opened background job in the user view (job review F2, F8, F9)", () => {
	void it("does not match the command: and output: labels with an empty-line search (F8)", async () => {
		const opened = await open(jobWithLog("compiled\n"), "^$");

		assert.deepEqual(
			opened.lines.filter((line) => /command:|output:/.test(line)),
			[],
		);
	});

	void it("tells the user that the log was cut, as the agent's page does (F9)", async () => {
		const opened = await open(jobWithLog("tail of the log\n", { logCuts: 2 }));

		assert.match(opened.lines.join("\n"), /log cut 2 times/);
		assert.match(JSON.stringify(opened.display), /log cut 2 times/);
	});

	void it("sends no terminal sequence from a job's signal to the terminal (F2)", () => {
		const job = jobWithLog("", {
			state: "exited",
			exitCode: null,
			endedAt: 1,
			signal: "SIGX\u001b]52;c;cHduZWQ=\u0007",
		});

		const state = childStateFixture({ state: "idle", jobs: [job], updatedAt: OBSERVATION_T0 });

		const child = {
			id: "abc",
			name: "builder",
			mode: "background",
			startTime: OBSERVATION_T0 - 1000,
			sessionFile: "/tmp/builder.jsonl",
		} satisfies ObservedChild;

		const display = summaryDisplay(
			child,
			{ kind: "ok", raw: "", state },
			{ now: OBSERVATION_T0, isProcessAlive: () => true },
		);

		const rendered = renderStatusResult(
			{ content: [{ type: "text", text: "header" }], details: { view: "summary", display } },
			{ expanded: true },
			rendererTheme(),
			{ ...RENDER_KEY_HINTS, args: { who: "builder" } },
			(code) => code.split("\n"),
		).render(120);

		assert.ok(!rendered.join("\n").includes("\u001b]52"));
		assert.match(rendered.join("\n"), /SIGX\\u001b\]52/);
	});
});
