// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./support/index.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * The verdict of the mid-stream report check (scripts/live-report-race-judge.mjs, issue 17) on synthetic sessions and
 * race logs. The rule comes from the issue 17 ticket: the race happened only when Pi took the kid's report into the
 * coordinator's run right after a reply with no tool call, inside the same run, so with no `agent_end` in between. A
 * report delivered during the durable turn's hold (ticket 15) follows such a reply in the session too, after an
 * `agent_end`, and must not count.
 */
type RaceEvent = { event: string; agent: string; at: number; toolCalls?: number; text?: string };

type SessionEntry = { type: string; timestamp: string; customType?: string; content?: string; message?: object };

type Verdict = { outcome: string; missing?: string[]; reportAfterReplyMs?: number; answerAfterReportMs?: number };

type JudgeModule = {
	COORDINATOR: string;
	KID: string;
	judgeRaceRun: (run: {
		coordinator?: { entries: SessionEntry[] };
		root?: { entries: SessionEntry[] };
		events: RaceEvent[];
	}) => Verdict;
};

// A computed specifier, as test/live-busy-parent-measure.test.ts loads its script module: the .mjs has no declarations.
const judge: JudgeModule = await import(new URL("../scripts/live-report-race-judge.mjs", import.meta.url).href);

const T0 = Date.parse("2026-11-04T12:00:00.000Z");

const iso = (ms: number) => new Date(T0 + ms).toISOString();

const reply = (ms: number, text: string): SessionEntry => ({
	type: "message",
	timestamp: iso(ms),
	message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
});

const kidReport = (ms: number): SessionEntry => ({
	type: "custom_message",
	customType: "subagent_result",
	timestamp: iso(ms),
	content: 'Sub-agent "rm-kid" completed (5s).\n\nKID-DONE',
});

const rootResult = (text: string): SessionEntry => ({
	type: "custom_message",
	customType: "subagent_result",
	timestamp: iso(60_000),
	content: `Sub-agent "rm-coordinator" completed (40s).\n\n${text}`,
});

const LIST = "1. The ocean covers most of Earth.\n2. ...\n50. ...";

const ANSWER = "GOT RESULT: KID-DONE\n1. Rivers flow downhill.";

const coordinatorEvent = (ms: number, event: string, extra: Partial<RaceEvent> = {}): RaceEvent => ({
	event,
	agent: "rm-coordinator",
	at: T0 + ms,
	...extra,
});

const replyEnd = (ms: number, toolCalls = 0) => coordinatorEvent(ms, "assistant_end", { toolCalls });

const reportStart = (ms: number) => coordinatorEvent(ms, "report_start", { text: kidReport(ms).content });

void describe("mid-stream report check verdict (issue 17)", () => {
	void it("calls a run answered when the report came in right after the turn-ending reply and the answer reached the root", () => {
		const verdict = judge.judgeRaceRun({
			coordinator: { entries: [reply(1000, LIST), kidReport(1004), reply(5004, ANSWER)] },
			root: { entries: [rootResult(ANSWER)] },
			events: [replyEnd(0, 1), replyEnd(1000), reportStart(1004), replyEnd(5004), coordinatorEvent(5006, "agent_end")],
		});

		assert.equal(verdict.outcome, "answered");
		assert.equal(verdict.reportAfterReplyMs, 4);
		assert.equal(verdict.answerAfterReportMs, 4000);
	});

	void it("does not count a report that the durable turn's hold delivered after an agent_end", () => {
		// The reviewer's case: the same session order, but the run ended its loop and held before the report came.
		const verdict = judge.judgeRaceRun({
			coordinator: { entries: [reply(1000, LIST), kidReport(11_000), reply(15_000, ANSWER)] },
			root: { entries: [rootResult(ANSWER)] },
			events: [
				replyEnd(0, 1),
				replyEnd(1000),
				coordinatorEvent(1002, "agent_end"),
				reportStart(11_000),
				replyEnd(15_000),
				coordinatorEvent(15_002, "agent_end"),
			],
		});

		assert.equal(verdict.outcome, "not-exercised");
	});

	void it("calls a run lost when the race happened and no answer follows the report", () => {
		const verdict = judge.judgeRaceRun({
			coordinator: { entries: [reply(1000, LIST), kidReport(1003)] },
			root: { entries: [rootResult(LIST)] },
			events: [replyEnd(0, 1), replyEnd(1000), reportStart(1003)],
		});

		assert.equal(verdict.outcome, "lost");
	});

	void it("does not count a report taken in at a tool boundary", () => {
		const verdict = judge.judgeRaceRun({
			coordinator: { entries: [kidReport(2005), reply(6000, ANSWER)] },
			root: { entries: [rootResult(ANSWER)] },
			events: [replyEnd(0, 1), replyEnd(2000, 1), reportStart(2005), replyEnd(6000)],
		});

		assert.equal(verdict.outcome, "not-exercised");
	});

	void it("reads a run without the coordinator's race log as unreadable", () => {
		const verdict = judge.judgeRaceRun({
			coordinator: { entries: [reply(1000, LIST), kidReport(1004), reply(5004, ANSWER)] },
			root: { entries: [rootResult(ANSWER)] },
			events: [],
		});

		assert.equal(verdict.outcome, "unreadable");
		assert.deepEqual(verdict.missing, ["race log"]);
	});
});
