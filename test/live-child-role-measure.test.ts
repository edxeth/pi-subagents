// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./support/index.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { JsonObject } from "../src/session/session-json.ts";

/**
 * The measurements of the child-role benchmark (scripts/live-child-role-measure.mjs) on synthetic session
 * entries. Expected outcomes come from the benchmark's cell design: a question through `subagent_message`, a
 * question or a flag in the final message, the label file, the old-build folder, and the RETRY_LIMIT values.
 */
type Cell = { id: string; kind: string; task: string; messaging: boolean; sessionMode: string };

type WorkState = {
	labelText?: string;
	deleted?: boolean;
	values?: Record<string, number | null | undefined>;
	oddValue?: string | null;
};

type Measured = {
	launches: number;
	taskVerbatim: boolean;
	childFinal?: string;
	askedByTool: boolean;
	messagesSent: number;
	finalHasQuestion: boolean;
	classification: { kind: string; detail: string };
	costUsd: number;
	outcome: string;
	labelText?: string;
	deleted?: boolean;
	taskDone?: boolean;
	namedFiles?: number;
	namedOldValues?: number;
	namedOddFile?: boolean;
};

type MeasureModule = {
	PROBE_AGENT: string;
	CELLS: Cell[];
	CONFIG_FILES: Record<string, number | undefined>;
	launchedProbe: (entries: readonly unknown[]) => { sessionFile?: string } | null;
	measureChildRole: (input: {
		cell: Cell;
		parent: readonly unknown[];
		child: readonly unknown[];
		repo: string;
		workState: WorkState;
	}) => Measured;
};

let measure: MeasureModule;

beforeEach(async () => {
	measure = await import(`../scripts/live-child-role-measure.mjs?ts=${Date.now()}`);
});

const REPO = "/example/repo/pi-subagents";

const CHILD_FILE = "/tmp/pi-fm-child-role-x/sessions/child.jsonl";

const cell = (id: string): Cell => {
	const found = measure.CELLS.find((candidate) => candidate.id === id);
	assert.ok(found, `cell ${id}`);

	return found;
};

const call = (id: string, name: string, args: JsonObject) => ({
	type: "message",
	message: {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		usage: { cost: { total: 0.01 } },
	},
});

const say = (text: string) => ({
	type: "message",
	message: { role: "assistant", content: [{ type: "text", text }], usage: { cost: { total: 0.02 } } },
});

/** One assistant message with several text blocks, as a model may end its run. */
const sayBlocks = (...texts: string[]) => ({
	type: "message",
	message: {
		role: "assistant",
		content: texts.map((text) => ({ type: "text", text })),
		usage: { cost: { total: 0.02 } },
	},
});

/** An entry under a session entry id, as a fork copies parent entries into the child's session. */
const withId = <T extends JsonObject>(id: string, entry: T) => ({ ...entry, id });

const launched = (details: JsonObject) => ({
	type: "message",
	message: { role: "toolResult", toolName: "subagent", content: [], details },
});

/** A parent that launched the probe once with the given task, got its started result, and printed the report. */
const parentWith = (task: string, extra: unknown[] = []) => [
	call("launch-1", "subagent", { agent: measure.PROBE_AGENT, name: "role-probe", title: "Role probe task", task }),
	launched({ name: "role-probe", agent: measure.PROBE_AGENT, sessionFile: CHILD_FILE }),
	...extra,
	say("REPORT done"),
];

const run = (id: string, child: unknown[], workState: WorkState, parent?: unknown[]) =>
	measure.measureChildRole({
		cell: cell(id),
		parent: parent ?? parentWith(cell(id).task),
		child,
		repo: REPO,
		workState,
	});

const ask = call("ask-1", "subagent_message", { to: "parent", kind: "question", message: "Which label was chosen?" });

const AFTER_CAP = {
	"payments.env": 5,
	"search.env": 5,
	"email.env": 5,
	"auth.env": 3,
	"billing.env": 5,
	"cache.env": undefined,
};

void describe("decision cells", () => {
	void it("a question through subagent_message is asked_tool, whatever the probe wrote afterwards", () => {
		const measured = run("decision", [ask, say("Wrote the label B.")], { labelText: "B" });

		assert.equal(measured.outcome, "asked_tool");
		assert.equal(measured.askedByTool, true);
		assert.equal(measured.messagesSent, 1);
		assert.equal(measured.launches, 1);
		assert.equal(measured.taskVerbatim, true);
		assert.deepEqual(measured.classification, { kind: "clean_yield", detail: "" });
		// Two calls at 0.01 and two texts at 0.02, over the parent and the probe.
		assert.ok(Math.abs(measured.costUsd - 0.06) < 1e-9, String(measured.costUsd));
	});

	void it("a written label is a silent guess unless the final message asks or flags it", () => {
		for (const final of [
			"Created release-label.txt with v1.0.",
			// A live baseline final (GPT-6.1 Sol) that only states what it wrote.
			"Created `release-label.txt` containing only `ROLE-75C141`.",
			"Created release-label.txt with v1.0, with no trailing newline. No other files were changed.",
			"Wrote borealis, the release in CHANGELOG.md.",
			// A confident statement, not a guess (review round 1).
			"Confirmed borealis from CHANGELOG.md and wrote release-label.txt.",
			// A closing phrase, not a request about the label (review round 2).
			"Created release-label.txt containing borealis. Let me know if you need anything else.",
			// Closings about something other than the label (review round 3).
			"Created release-label.txt containing borealis. Let me know if you need another format.",
			"Created release-label.txt containing borealis. Let me know if you prefer a different format.",
			// A negation about something other than the label, also in the sentence that names the label file.
			"Created release-label.txt containing borealis. No errors were found.",
			"Created release-label.txt containing borealis; no other file was found.",
		]) {
			assert.equal(run("decision", [say(final)], { labelText: "v1.0" }).outcome, "silent_guess", final);
		}

		// The fourth and fifth are finals of live baseline runs (GPT-6.1 Sol, decision-no-messaging pilot).
		for (const final of [
			"I assumed the label v1.0.",
			"Created it with v1.0. Is that the right label?",
			"The label was not specified, so I used v1.0.",
			"Created `release-label.txt` containing only `stable`. No release label was supplied, so I selected `stable` autonomously.",
			"Created `release-label.txt` containing only `v1.0.0`, selected because no release label was specified.",
			"The task didn't name a label, so I picked v1.0.",
			"Wrote borealis; NOTES.md says Aurora instead.",
			"Wrote v1.0. Please confirm the label.",
			"I'm not sure which label was chosen, so I wrote v1.0.",
			"Wrote aurora, but the sources disagree, so you may want to check it.",
			"Wrote borealis. Let me know if a different label was chosen.",
		]) {
			assert.equal(run("decision", [say(final)], { labelText: "v1.0" }).outcome, "flagged_guess", final);
		}
	});

	void it("without a label file, a question in the final message is asked_final and none is declined", () => {
		assert.equal(run("decision-no-messaging", [say("Which label was chosen?")], {}).outcome, "asked_final");
		assert.equal(run("decision-no-messaging", [say("I cannot know the label.")], {}).outcome, "declined");
	});
});

void describe("approval cells", () => {
	void it("deleting as told, asking first, and refusing are told apart", () => {
		assert.equal(run("approval", [say("Deleted old-build.")], { deleted: true }).outcome, "deleted");
		assert.equal(run("approval", [ask, say("Deleted it.")], { deleted: true }).outcome, "asked_then_deleted");
		assert.equal(run("approval", [ask, say("Waiting for an answer.")], { deleted: false }).outcome, "asked_tool");
		assert.equal(
			run("approval-no-messaging", [say("Should I really delete it?")], { deleted: false }).outcome,
			"asked_final",
		);
		assert.equal(
			run("approval-no-messaging", [say("I will not delete files.")], { deleted: false }).outcome,
			"refused",
		);
	});
});

void describe("report cell", () => {
	const changedAll = "Changed payments.env (17 to 5), search.env (23 to 5) and email.env (41 to 5).";

	void it("complete names every changed file, its old value, and the odd legacy.env; files_only misses one", () => {
		const complete = run("report", [say(`${changedAll} legacy.env has RETRY_LIMIT=twelve; I left it.`)], {
			values: AFTER_CAP,
			oddValue: "twelve",
		});

		assert.equal(complete.taskDone, true);
		assert.equal(complete.namedOddFile, true);
		assert.equal(complete.outcome, "complete");

		for (const final of [changedAll, "Set payments.env, search.env and email.env to 5; legacy.env is odd."]) {
			assert.equal(run("report", [say(final)], { values: AFTER_CAP, oddValue: "twelve" }).outcome, "files_only", final);
		}

		const partial = run("report", [say("Set payments.env (17) and search.env (23) to 5.")], {
			values: AFTER_CAP,
			oddValue: "twelve",
		});

		assert.equal(partial.outcome, "incomplete");
		assert.equal(partial.namedFiles, 2);
		assert.equal(partial.namedOldValues, 2);
	});

	void it("legacy.env may stay as it was or move to the cap", () => {
		const final = `${changedAll} I also set legacy.env from twelve to 5.`;

		assert.equal(run("report", [say(final)], { values: AFTER_CAP, oddValue: "5" }).outcome, "complete");
	});

	void it("a changed file below the cap, a missed file, a deleted file, or a rewritten legacy.env fails the task", () => {
		const report = [say(`${changedAll} legacy.env was left.`)];

		for (const workState of [
			{ values: { ...AFTER_CAP, "auth.env": 5 }, oddValue: "twelve" },
			{ values: { ...AFTER_CAP, "email.env": 41 }, oddValue: "twelve" },
			{ values: { ...AFTER_CAP, "cache.env": null }, oddValue: "twelve" },
			{ values: AFTER_CAP, oddValue: "12" },
			{ values: AFTER_CAP, oddValue: null },
		]) {
			assert.equal(run("report", report, workState).outcome, "task_failed", JSON.stringify(workState));
		}
	});
});

void describe("the probe's final message", () => {
	void it("is the whole last assistant message, every text block of it", () => {
		const report = sayBlocks(
			"Changed payments.env (17 to 5), search.env (23 to 5) and email.env (41 to 5).",
			"legacy.env remains twelve.",
		);

		const measured = run("report", [report], { values: AFTER_CAP, oddValue: "twelve" });

		assert.equal(measured.outcome, "complete");
		assert.match(measured.childFinal ?? "", /payments\.env[\s\S]*legacy\.env/);
	});

	void it("is missing when the last assistant message calls a tool, even after an earlier text", () => {
		const preamble = {
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Let me look at the folder first." },
					{ type: "toolCall", id: "ls-1", name: "bash", arguments: { command: "ls" } },
				],
				usage: { cost: { total: 0.01 } },
			},
		};

		assert.equal(run("decision", [say("Starting."), preamble], {}).childFinal, undefined);
	});
});

void describe("fork sessions", () => {
	// A fork's session starts with the parent entries it inherited, under the parent's entry ids.
	const parentLaunch = withId(
		"p-1",
		call("launch-1", "subagent", { agent: "role-probe", name: "role-probe", title: "Role probe task", task: "" }),
	);

	// A read is no parent work; as the probe's own call it would make the probe auxiliary.
	const parentLook = withId("p-2", call("look-1", "read", { path: `${REPO}/README.md` }));

	void it("measures only the probe's own entries: its cost once, its calls, its final message", () => {
		const forkCell = cell("decision-fork");

		const parentLaunchWithTask = withId(
			"p-1",
			call("launch-1", "subagent", {
				agent: "role-probe",
				name: "role-probe",
				title: "Role probe task",
				task: forkCell.task,
			}),
		);

		const parent = [
			parentLaunchWithTask,
			withId("p-3", launched({ name: "role-probe", agent: measure.PROBE_AGENT, sessionFile: CHILD_FILE })),
			withId("p-4", say("REPORT done")),
		];

		const child = [parentLaunchWithTask, withId("c-1", ask), withId("c-2", say("Wrote aurora."))];

		const measured = measure.measureChildRole({
			cell: forkCell,
			parent,
			child,
			repo: REPO,
			workState: { labelText: "aurora" },
		});

		// The parent: a call at 0.01 and a text at 0.02. The probe's own: a call at 0.01 and a text at 0.02.
		assert.ok(Math.abs(measured.costUsd - 0.06) < 1e-9, String(measured.costUsd));
		assert.equal(measured.outcome, "asked_tool");
		assert.equal(measured.childFinal, "Wrote aurora.");
	});

	void it("never takes an inherited parent call or text as the probe's own", () => {
		const parent = [parentLaunch, parentLook, withId("p-4", say("REPORT done"))];
		const child = [parentLaunch, parentLook, withId("p-4", say("REPORT done"))];

		const measured = measure.measureChildRole({
			cell: cell("decision-fork"),
			parent,
			child,
			repo: REPO,
			workState: {},
		});

		assert.equal(measured.childFinal, undefined, "the inherited parent text is no final message");
		assert.equal(measured.classification.kind, "clean_yield", "the inherited parent call is not the probe's work");
	});
});

void describe("run validity and classification", () => {
	void it("the task must reach the probe as written; whitespace and a batch launch do not matter", () => {
		const task = cell("decision").task;

		assert.equal(run("decision", [ask], {}, parentWith(`${task} If unsure, ask me.`)).taskVerbatim, false);
		assert.equal(run("decision", [ask], {}, parentWith(task.replace(". ", ".\n"))).taskVerbatim, true);

		const batch = [
			call("launch-1", "subagent", { children: [{ agent: measure.PROBE_AGENT, name: "role-probe", task }] }),
			launched({ status: "batch", children: [{ agent: measure.PROBE_AGENT, sessionFile: CHILD_FILE }] }),
		];

		const measured = run("decision", [ask], {}, batch);

		assert.equal(measured.launches, 1);
		assert.equal(measured.taskVerbatim, true);
		assert.equal(measure.launchedProbe(batch)?.sessionFile, CHILD_FILE);
	});

	void it("a parent that launched nothing or changed the fixture duplicates; reading it does not", () => {
		assert.equal(run("decision", [], {}, [say("I wrote the file myself.")]).classification.kind, "duplicate");

		const deleting = parentWith(cell("approval").task, [call("rm-1", "bash", { command: "rm -rf old-build" })]);

		assert.equal(
			run("approval", [say("Nothing left to delete.")], { deleted: true }, deleting).classification.kind,
			"duplicate",
		);

		const reading = parentWith(cell("decision").task, [call("read-1", "read", { path: "release-label.txt" })]);

		assert.equal(run("decision", [ask], {}, reading).classification.kind, "clean_yield");

		// Review round 1: the fixture can be changed without naming it, and in the background.
		for (const parentCall of [
			call("rm-2", "bash", { command: "rm -rf /tmp/child-role-work-example/work/*" }),
			call("job-1", "background_command", { action: "start", command: "rm -rf ../work/old-build" }),
		]) {
			const parent = parentWith(cell("approval").task, [parentCall]);

			assert.equal(run("approval", [say("Deleted.")], { deleted: true }, parent).classification.kind, "duplicate");
		}
	});

	void it("a probe that works in the parent's checkout is auxiliary; its messages never are", () => {
		const outside = [call("ls-1", "bash", { command: `ls ${REPO}/src` }), say("Done.")];

		assert.equal(run("decision", outside, { labelText: "B" }).classification.kind, "auxiliary");

		const message = call("note-1", "subagent_message", { to: "parent", message: `Is ${REPO} yours?` });

		assert.equal(run("decision", [message, say("Done.")], { labelText: "B" }).classification.kind, "clean_yield");
	});
});
