import { createTestDir } from "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as fc from "fast-check";
import { createTranscriptReader, type TranscriptRun } from "../widget-session-stats.ts";
import type { SessionEntryLike, SessionMessageLike } from "../../session/session.ts";
import type { RunningSubagent } from "../../types.ts";
import { expandedPanels } from "../../../test/support/expanded-panels.ts";
import { panelLines, widgetOver } from "../../../test/support/panel-lines.ts";

const NOW = 1_800_000_000_000;

const LAUNCH = { type: "custom", customType: "pi-subagents_launch_metadata", data: { name: "child" } };

function entry(msAgo: number | undefined, message: SessionMessageLike) {
	return msAgo === undefined
		? { type: "message", message }
		: { type: "message", timestamp: new Date(NOW - msAgo).toISOString(), message };
}

function user(msAgo: number) {
	return entry(msAgo, { role: "user", content: [{ type: "text", text: "go" }] });
}

function calls(msAgo: number | undefined, ...named: Array<[string, string]>) {
	return entry(msAgo, {
		role: "assistant",
		content: named.map(([id, name]) => ({ type: "toolCall", id, name })),
	});
}

function result(msAgo: number, id: string) {
	return entry(msAgo, { role: "toolResult", toolCallId: id, content: [{ type: "text", text: "ok" }] });
}

function reply(msAgo: number, text: string) {
	return entry(msAgo, { role: "assistant", content: [{ type: "text", text }] });
}

function sessionAgent(sessionFile: string, startedMsAgo = 600_000) {
	const agent: RunningSubagent = {
		id: "child-step",
		name: "Step",
		agent: "worker",
		task: "Run the benchmark",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		blocking: false,
		async: true,
		startTime: NOW - startedMsAgo,
		sessionFile,
	};

	return agent;
}

function sessions(t: TestContext) {
	t.mock.timers.enable({ apis: ["Date"], now: NOW });
	const dir = mkdtempSync(join(tmpdir(), "widget-step-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let count = 0;

	return (entries: unknown[], startedMsAgo?: number) => {
		const sessionFile = join(dir, `child-${++count}.jsonl`);

		if (entries.length > 0) writeFileSync(sessionFile, entries.map((line) => JSON.stringify(line)).join("\n") + "\n");

		return sessionAgent(sessionFile, startedMsAgo);
	};
}

function activityLine(agent: RunningSubagent, width = 120) {
	const widget = widgetOver(() => [agent], expandedPanels());
	widget.refreshRunningSubagentState(agent);

	return panelLines(widget, width).at(-1);
}

void describe("widget step time", () => {
	void it("counts a pending call from the message that made it, live, while no result is written", (t) => {
		const agent = sessions(t)([user(300_000), calls(125_000, ["c1", "codemode"])]);
		const widget = widgetOver(() => [agent], expandedPanels());
		widget.refreshRunningSubagentState(agent);

		assert.equal(panelLines(widget).at(-1), "     codemode… · 2m 5s");
		t.mock.timers.tick(5_000);
		assert.equal(panelLines(widget).at(-1), "     codemode… · 2m 10s", "the time counts up between renders");
	});

	void it("counts the model's next reply from the newest result", (t) => {
		const agent = sessions(t)([user(300_000), calls(200_000, ["c1", "bash"]), result(30_000, "c1")]);

		assert.equal(activityLine(agent), "     thinking… · 30s");
	});

	void it("counts the call a sequential batch still runs from the result before it", (t) => {
		const agent = sessions(t)([calls(100_000, ["c1", "bash"], ["c2", "read"]), result(40_000, "c1")]);

		assert.equal(activityLine(agent), "     reading… · 40s");
	});

	void it("counts a reply from when it was written", (t) => {
		const agent = sessions(t)([user(300_000), reply(45_000, "Found the bug in auth.ts.")]);

		assert.equal(activityLine(agent), "     Found the bug in auth.ts. · 45s");
	});

	void it("counts a resumed run without a message yet from its launch, not from the earlier run", (t) => {
		const agent = sessions(t)([user(900_000), reply(800_000, "old answer"), LAUNCH], 8_000);

		assert.equal(activityLine(agent), "     thinking… · 8s");
	});

	void it("counts a resume that wrote no launch marker from its own launch, not from the earlier run's reply", (t) => {
		const session = sessions(t);
		const earlier = [LAUNCH, user(86_500_000), reply(86_400_000, "previous run reply")];
		const agent = { ...session(earlier, 5_000), launchEntryCount: earlier.length };
		const widget = widgetOver(() => [agent], expandedPanels());
		widget.refreshRunningSubagentState(agent);

		assert.equal(panelLines(widget).at(-1), "     thinking… · 5s");
		writeFileSync(agent.sessionFile, [...earlier, user(4_000)].map((line) => JSON.stringify(line)).join("\n") + "\n");
		widget.refreshRunningSubagentState(agent);
		assert.equal(panelLines(widget).at(-1), "     thinking… · 4s");
	});

	void it("counts a resume whose launch marker came after its first call from that call", (t) => {
		const earlier = [LAUNCH, user(86_500_000), reply(86_400_000, "previous run reply")];
		const current = [user(10_000), calls(8_000, ["c1", "codemode"]), LAUNCH];
		const agent = { ...sessions(t)([...earlier, ...current], 12_000), launchEntryCount: earlier.length };

		assert.equal(activityLine(agent), "     codemode… · 8s");
	});

	void it("shows starting since launch while the transcript does not exist", (t) => {
		const agent = sessions(t)([], 3_000);

		assert.equal(activityLine(agent), "     starting… · 3s");
	});

	void it("shows no time when the newest message has no readable timestamp", (t) => {
		const session = sessions(t);
		const missing = session([user(300_000), calls(undefined, ["c1", "bash"])]);
		const garbled = session([user(300_000), { ...calls(undefined, ["c1", "bash"]), timestamp: "yesterday-ish" }]);

		assert.equal(activityLine(missing), "     running command…");
		assert.equal(activityLine(garbled), "     running command…");
	});

	void it("cuts a long reply so its time stays whole within the terminal width", (t) => {
		const agent = sessions(t)([user(300_000), reply(125_000, "word ".repeat(30).trim())]);
		const line = activityLine(agent, 60) ?? "";

		assert.ok(visibleWidth(line) <= 56, `the line fits the widget's 56 cells: ${line}`);
		assert.match(line, /^ {5}word word .*… · 2m 5s$/);
	});

	void it("starts the step at the newest message of the run, at the run's start without one, unknown without a readable stamp", () => {
		const dir = createTestDir();
		let count = 0;

		const stamp = fc.oneof(
			fc
				.integer({ min: 946_684_800_000, max: 4_102_444_800_000 })
				.map((ms) => ({ ms, value: new Date(ms).toISOString() })),
			fc
				.constantFrom(undefined, null, 1_800_000_000_000, "", "yesterday-ish", "2026-13-45T99:99:99Z")
				.map((value) => ({ ms: undefined, value })),
		);

		const spec = fc.record({ type: fc.constantFrom("message", "custom", "compaction", "model_change"), stamp });

		fc.assert(
			fc.property(
				fc.array(spec, { maxLength: 12 }),
				fc.nat(),
				fc.integer({ min: 0, max: NOW }),
				(specs, seed, runStart) => {
					const start = seed % (specs.length + 1);

					const entries = specs.map(({ type, stamp: { value } }) => {
						const written: SessionEntryLike = { type };

						if (value !== undefined) written.timestamp = value;

						if (type === "message") written.message = { role: "toolResult", toolCallId: "c1", content: [] };

						return written;
					});

					const newest = specs.slice(start).findLast((written) => written.type === "message");

					const sessionFile = join(dir, `child-${count++}.jsonl`);
					const run: TranscriptRun = { sessionFile, startTime: runStart, launchEntryCount: start };

					writeFileSync(sessionFile, entries.map((written) => `${JSON.stringify(written)}\n`).join(""));
					createTranscriptReader(() => undefined)(run);

					assert.equal(run.activityStartedAt, newest ? newest.stamp.ms : runStart);
				},
			),
		);
	});

	void it("re-reads an unchanged transcript after a reload, so a stuck step still gets its time", (t) => {
		const agent = sessions(t)([user(300_000), calls(125_000, ["c1", "codemode"])]);
		widgetOver(() => [agent], expandedPanels()).refreshRunningSubagentState(agent);
		agent.activityStartedAt = undefined;

		assert.equal(activityLine(agent), "     codemode… · 2m 5s");
	});
});
