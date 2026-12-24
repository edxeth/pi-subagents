import * as fc from "fast-check";
import { agentsBusySpan, jobsBusySince } from "../busy-span.ts";
import { outstandingWork } from "../../child-run/outstanding-work.ts";
import { SubagentWidgetManager } from "../widget.ts";
import type { RunningSubagent } from "../../types.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { panelLines } from "../../../test/support/panel-lines.ts";

const MINUTE = 60_000;

const T0 = 1_800_000_000_000;

function ran(startedAt: number, endedAt?: number) {
	return endedAt === undefined
		? { state: "running" as const, startedAt }
		: { state: "exited" as const, startedAt, endedAt };
}

function agent(id: string, startTime: number) {
	const running: RunningSubagent = {
		id,
		name: id,
		agent: "worker",
		task: "Hold the panel open",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		blocking: false,
		async: true,
		startTime,
		sessionFile: `/nonexistent/${id}.jsonl`,
	};

	return running;
}

function coveredStretchStart(jobs: readonly ReturnType<typeof ran>[], now: number) {
	if (!jobs.some((job) => job.state === "running")) return undefined;
	const covered = (t: number) => jobs.some((job) => job.startedAt <= t && t <= (job.endedAt ?? now));
	let start = now;

	while (covered(start - 0.5)) start -= 0.5;

	return start;
}

void describe("panel header time: the current unbroken stretch in which something ran (README UI, Jobs widget)", () => {
	void it("keeps counting from the first job when it ends while a later job still runs", () => {
		assert.equal(jobsBusySince([ran(0, 10 * MINUTE), ran(5 * MINUTE)]), 0);
	});

	void it("starts over after a moment with no running job", () => {
		assert.equal(jobsBusySince([ran(0, 3 * MINUTE), ran(5 * MINUTE)]), 5 * MINUTE);
	});

	void it("follows a chain of overlapping jobs back to its first start, and counts a job that starts as another ends as no gap", () => {
		assert.equal(jobsBusySince([ran(7, 9), ran(0, 4), ran(3, 8), ran(9)]), 0);
	});

	void it("has no time when no job runs", () => {
		assert.equal(jobsBusySince([ran(0, 5)]), undefined);
		assert.equal(jobsBusySince([]), undefined);
	});

	void it("matches the covered stretch for any mix of ended and running jobs", () => {
		const now = 100;

		const anyJob = fc
			.tuple(fc.integer({ min: 0, max: now }), fc.option(fc.integer({ min: 0, max: now }), { nil: undefined }))
			.map(([start, end]) => (end === undefined ? ran(start) : ran(Math.min(start, end), Math.max(start, end))));

		fc.assert(
			fc.property(fc.array(anyJob, { maxLength: 8 }), (jobs) => {
				assert.equal(jobsBusySince(jobs), coveredStretchStart(jobs, now));
			}),
		);
	});

	void it("keeps the Agents header counting from the first subagent when it ends while another runs, and starts over once none runs", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const agents = [agent("first", T0 - 10 * MINUTE), agent("second", T0 - 5 * MINUTE)];
		const widget = new SubagentWidgetManager(() => [...agents]);
		const header = () => panelLines(widget)[0] ?? "";

		assert.match(header(), /2 running · 10m 0s/);
		agents.shift();
		t.mock.timers.tick(2 * MINUTE);
		assert.match(header(), /1 running · 12m 0s/, "the first one's end leaves the time running on");
		agents.length = 0;
		assert.deepEqual(panelLines(widget), []);
		agents.push(agent("third", Date.now()));
		t.mock.timers.tick(MINUTE);
		assert.match(header(), /1 running · 1m 0s/, "after a moment with none running the time starts over");
	});

	void it("follows the running map between draws, so an idle moment no draw saw still starts the Agents time over", () => {
		const { running } = outstandingWork;

		try {
			running.set("first", agent("first", T0));
			running.set("second", agent("second", T0 + 5 * MINUTE));
			running.delete("first");
			assert.equal(agentsBusySpan.since, T0, "the first one's end keeps the span");
			running.delete("second");
			running.set("third", agent("third", T0 + 20 * MINUTE));
			assert.equal(agentsBusySpan.since, T0 + 20 * MINUTE);
		} finally {
			running.clear();
		}

		assert.equal(agentsBusySpan.since, undefined);
	});
});
