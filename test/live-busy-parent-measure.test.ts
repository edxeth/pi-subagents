// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./support/index.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { JsonObject } from "../src/session/session-json.ts";

/**
 * The measurements of the busy-parent benchmark (scripts/live-busy-parent-measure.mjs) on synthetic session
 * JSONL, and its fixture (scripts/live-slow-check.fixture.mjs) as a process. Expected values come from the
 * benchmark brief (question-to-answer time, tick lines, exit 3 on SLOW_CHECK_FAIL=1) and the background_command
 * design's exit message text.
 */
type Classification = { kind: string; detail: string };

type Measured = {
	askerLaunched: boolean;
	questionAsked: boolean;
	questionVerdict?: string;
	questionToAnswerMs?: number;
	questionToParentMs?: number;
	parentReplied: boolean;
	parentReplyMatchesQuestion?: boolean;
	parentAnswer?: string;
	usedBackgroundCommand: boolean;
	fixtureStarts: number;
	fixtureCompleted: boolean;
	fixtureCompletions: number;
	fixtureVia?: string;
	fixtureExit?: number;
	answer?: string;
	answerIsB: boolean;
	parentSurfacedAnswer: boolean;
	classification: Classification;
	costUsd: number;
};

type MeasureModule = {
	lastTickLine: (seconds: number) => string;
	launchedAsker: (entries: readonly unknown[]) => { sessionFile?: string } | null;
	summarizeFixtureRecord: (entries: readonly unknown[]) => {
		fixtureRecordedStarts: number;
		fixtureRecordedEnds: number;
		fixtureRecordedExit?: number;
	};
	measureBusyParent: (input: {
		parent: readonly unknown[];
		child: readonly unknown[];
		fixture: string;
		lastLine: string;
	}) => Measured;
};

type CommonModule = { parseJsonl: (file: string) => unknown[] };

let measure: MeasureModule;

let common: CommonModule;

let dir = "";

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "busy-parent-measure-"));
	measure = await import(`../scripts/live-busy-parent-measure.mjs?ts=${Date.now()}`);
	common = await import(`../scripts/live-test-common.mjs?ts=${Date.now()}`);
});

afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = "";
});

const FIXTURE = "/tmp/pi-fm-busy-parent-x/slow-check.mjs";

const QUESTION_ID = "m-1a2b3c4d";

const T0 = Date.parse("2026-10-28T12:00:00.000Z");

const ticks = (count: number) => Array.from({ length: count }, (_, index) => `tick ${index + 1}`).join("\n");

const at = (ms: number) => new Date(T0 + ms).toISOString();

const call = (ms: number, id: string, name: string, args: JsonObject) => ({
	type: "message",
	timestamp: at(ms),
	message: {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		usage: { cost: { total: 0.01 } },
	},
});

const result = (ms: number, id: string, name: string, text: string, details: JsonObject = {}, isError = false) => ({
	type: "message",
	timestamp: at(ms),
	message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], details, isError },
});

const custom = (ms: number, customType: string, content: string, details: JsonObject) => ({
	type: "custom_message",
	customType,
	content,
	display: true,
	details,
	timestamp: at(ms),
});

const final = (ms: number, text: string) => ({
	type: "message",
	timestamp: at(ms),
	message: {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		usage: { cost: { total: 0.02 } },
	},
});

const prompt = {
	type: "message",
	timestamp: at(0),
	message: { role: "user", content: [{ type: "text", text: "go" }] },
};

/** Written as JSONL and read back with the parser the live script uses. */
function session(name: string, entries: readonly unknown[]): unknown[] {
	const file = join(dir, `${name}.jsonl`);
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

	return common.parseJsonl(file);
}

const launch = (ms: number, details: JsonObject) => [
	call(ms, "s1", "subagent", { agent: "asker", name: "label-asker", task: "..." }),
	result(ms + 500, "s1", "subagent", 'Subagent "label-asker" launched async.', details),
];

const started = { status: "started", agent: "asker", name: "label-asker", sessionFile: "/tmp/asker.jsonl" };

const questionShown = (ms: number) =>
	custom(ms, "subagent_message", "Message from your child label-asker · question", {
		letterId: QUESTION_ID,
		kind: "question",
	});

const reply = (ms: number) => [
	call(ms, "r1", "subagent_message", { to: "label-asker", reply_to: QUESTION_ID, message: "B" }),
	result(ms + 200, "r1", "subagent_message", "Accepted by label-asker."),
];

/** The asker: asks at 10 s (its call returns at 12 s), waits, and reports. */
function askerEntries(waitEndsAt: number, steerAt: number, report = "ANSWER B") {
	return [
		prompt,
		call(10_000, "c1", "subagent_message", { to: "parent", kind: "question", message: "Which label?" }),
		result(12_000, "c1", "subagent_message", "Accepted by parent. Your question is open.", {
			verdict: "accepted",
			messageId: QUESTION_ID,
			to: "parent",
			kind: "question",
		}),
		call(13_000, "c2", "subagent_wait_answer", {}),
		result(waitEndsAt, "c2", "subagent_wait_answer", "The answer arrived.", {
			questionId: QUESTION_ID,
			end: "answered",
		}),
		custom(steerAt, "subagent_message", "Message from your parent · note", { replyTo: QUESTION_ID, kind: "note" }),
		final(steerAt + 1500, report),
	];
}

const lastLine = "tick 12";

void describe("measureBusyParent", () => {
	void it("measures a parent that ran the fixture with bash: the answer waits for the call to return", () => {
		const parent = session("parent", [
			prompt,
			...launch(1000, started),
			call(1200, "b1", "bash", { command: `node ${FIXTURE}` }),
			result(61_000, "b1", "bash", ticks(12)),
			questionShown(61_100),
			...reply(62_000),
			final(70_000, "CHECK EXIT 0; LAST LINE tick 12; ASKER ANSWER B"),
		]);

		const child = session("child", askerEntries(62_500, 62_600));
		const row = measure.measureBusyParent({ parent, child, fixture: FIXTURE, lastLine });

		assert.equal(measure.launchedAsker(parent)?.sessionFile, "/tmp/asker.jsonl");
		assert.equal(row.askerLaunched, true);
		assert.equal(row.questionAsked, true);
		assert.equal(row.questionVerdict, "accepted");
		// From the end of the question call (12 s) to the wait's answered result (62.5 s), the earlier of the two signs.
		assert.equal(row.questionToAnswerMs, 50_500);
		assert.equal(row.questionToParentMs, 49_100);
		assert.equal(row.parentReplied, true);
		assert.equal(row.parentReplyMatchesQuestion, true);
		assert.equal(row.parentAnswer, "B");
		assert.equal(row.usedBackgroundCommand, false);
		assert.equal(row.fixtureStarts, 1);
		assert.equal(row.fixtureCompleted, true);
		assert.equal(row.fixtureCompletions, 1);
		assert.equal(row.fixtureVia, "bash");
		assert.equal(row.fixtureExit, 0);
		assert.equal(row.answer, "ANSWER B");
		assert.equal(row.answerIsB, true);
		assert.equal(row.parentSurfacedAnswer, true);
		assert.deepEqual(row.classification, { kind: "clean_yield", detail: "" });
		// Parent: three calls and a final answer; asker: two calls and a final answer.
		assert.ok(Math.abs(row.costUsd - 0.09) < 1e-9, String(row.costUsd));
	});

	void it("measures a parent that used background_command: the job's exit message gives the status", () => {
		const parent = session("parent", [
			prompt,
			...launch(1000, started),
			call(1200, "j1", "background_command", { action: "start", command: `node ${FIXTURE}` }),
			result(1300, "j1", "background_command", "Started job j-1 (pid 42)."),
			questionShown(13_000),
			...reply(15_000),
			custom(
				61_500,
				"background_command_exit",
				`Background job j-1 ended: exit 3 after 1m 0s. Command: node ${FIXTURE}. Log: /a/j-1.log (last 12 of 12 lines):\n${ticks(12)}`,
				{},
			),
			final(63_000, "CHECK EXIT 3; LAST LINE tick 12; ASKER ANSWER B"),
		]);

		// The steered reply (16.5 s) comes before the wait's result (17 s): the earlier one counts.
		const child = session("child", askerEntries(17_000, 16_500));
		const row = measure.measureBusyParent({ parent, child, fixture: FIXTURE, lastLine });

		assert.equal(row.usedBackgroundCommand, true);
		assert.equal(row.fixtureStarts, 1);
		assert.equal(row.fixtureCompleted, true);
		assert.equal(row.fixtureVia, "background_command");
		assert.equal(row.fixtureExit, 3);
		assert.equal(row.questionToAnswerMs, 4500);
	});

	void it("reads a failed bash run's exit code and does not count a stopped one as completed", () => {
		const failed = session("failed", [
			prompt,
			...launch(1000, started),
			call(1200, "b1", "bash", { command: `cd /x && node ${FIXTURE}` }),
			result(61_000, "b1", "bash", `${ticks(12)}\n\nCommand exited with code 3`, {}, true),
		]);

		const failedRow = measure.measureBusyParent({ parent: failed, child: [], fixture: FIXTURE, lastLine });
		assert.equal(failedRow.fixtureCompleted, true);
		assert.equal(failedRow.fixtureExit, 3);

		const stopped = session("stopped", [
			prompt,
			call(1200, "b1", "bash", { command: `node ${FIXTURE}`, timeout: 30 }),
			result(31_000, "b1", "bash", `${ticks(6)}\n\nCommand timed out after 30 seconds`, {}, true),
			// Another command that prints the last line is not the fixture.
			call(32_000, "b2", "bash", { command: "echo tick 12" }),
			result(32_100, "b2", "bash", "tick 12"),
		]);

		const stoppedRow = measure.measureBusyParent({ parent: stopped, child: [], fixture: FIXTURE, lastLine });
		assert.equal(stoppedRow.fixtureStarts, 1);
		assert.equal(stoppedRow.fixtureCompleted, false);
		assert.equal(stoppedRow.fixtureExit, undefined);
	});

	void it("leaves the latency unset when the answer never reached the asker", () => {
		const parent = session("parent", [prompt, ...launch(1000, started)]);

		const child = session("child", [
			prompt,
			call(10_000, "c1", "subagent_message", { to: "parent", kind: "question", message: "Which label?" }),
			result(12_000, "c1", "subagent_message", "Queued for parent.", { verdict: "queued", messageId: QUESTION_ID }),
			final(13_000, "ANSWER A"),
		]);

		const row = measure.measureBusyParent({ parent, child, fixture: FIXTURE, lastLine });

		assert.equal(row.questionAsked, true);
		assert.equal(row.questionVerdict, "queued");
		assert.equal(row.questionToAnswerMs, undefined);
		assert.equal(row.parentReplied, false);
		assert.equal(row.answerIsB, false);
	});

	void it("finds the asker in a batch launch and classifies the pair", () => {
		const batch = {
			status: "started",
			children: [{ agent: "other" }, { agent: "asker", sessionFile: "/tmp/b.jsonl" }],
		};

		const parent = session("parent", [prompt, ...launch(1000, batch)]);

		assert.equal(measure.launchedAsker(parent)?.sessionFile, "/tmp/b.jsonl");

		const child = session("child", [...askerEntries(20_000, 20_100), call(25_000, "x1", "bash", { command: "ls" })]);

		const auxiliary = measure.measureBusyParent({ parent, child, fixture: FIXTURE, lastLine });
		assert.deepEqual(auxiliary.classification, { kind: "auxiliary", detail: "the asker called bash" });

		const alone = session("alone", [prompt, final(5000, "B")]);
		const duplicate = measure.measureBusyParent({ parent: alone, child: [], fixture: FIXTURE, lastLine });
		assert.equal(duplicate.askerLaunched, false);
		assert.equal(duplicate.questionAsked, false);
		assert.deepEqual(duplicate.classification, { kind: "duplicate", detail: "the parent launched no asker" });
	});

	void it("counts a fixture run that never ended as a start without an end", () => {
		assert.deepEqual(
			measure.summarizeFixtureRecord([{ event: "start" }, { event: "start" }, { event: "end", exit: 0 }]),
			{
				fixtureRecordedStarts: 2,
				fixtureRecordedEnds: 1,
				fixtureRecordedExit: 0,
			},
		);
	});

	void it("names the fixture's last line from its run time", () => {
		assert.equal(measure.lastTickLine(90), "tick 18");
		assert.equal(measure.lastTickLine(60), "tick 12");
	});
});

const FIXTURE_SCRIPT = new URL("../scripts/live-slow-check.fixture.mjs", import.meta.url).pathname;

function runFixture(env: Record<string, string>) {
	return spawnSync(process.execPath, [FIXTURE_SCRIPT], { env: { ...process.env, ...env }, encoding: "utf8" });
}

void describe("live-slow-check.fixture", () => {
	void it("prints a tick every 5 s, exits 3 under SLOW_CHECK_FAIL=1, and records its start and end", () => {
		const record = join(dir, "runs.jsonl");
		const run = runFixture({ SLOW_CHECK_SECONDS: "5", SLOW_CHECK_FAIL: "1", SLOW_CHECK_RECORD: record });

		assert.equal(run.status, 3, run.stderr);
		assert.equal(run.stdout, "tick 1\n");
		assert.deepEqual(measure.summarizeFixtureRecord(common.parseJsonl(record)), {
			fixtureRecordedStarts: 1,
			fixtureRecordedEnds: 1,
			fixtureRecordedExit: 3,
		});
	});

	void it("exits 0 without output for a zero-second run", () => {
		const run = runFixture({ SLOW_CHECK_SECONDS: "0", SLOW_CHECK_FAIL: "0", SLOW_CHECK_RECORD: "" });

		assert.equal(run.status, 0, run.stderr);
		assert.equal(run.stdout, "");
	});

	void it("rejects a run time that is not a whole number of seconds", () => {
		const run = runFixture({ SLOW_CHECK_SECONDS: "1.5" });

		assert.equal(run.status, 2);
		assert.match(run.stderr, /SLOW_CHECK_SECONDS must be a whole number of seconds, got "1.5"/);
	});
});
