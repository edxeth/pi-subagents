import { rmSync } from "node:fs";
import { type ChildJob, writeChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { registerSubagentStatusTool } from "../../src/observe/subagent-status-tool.ts";
import type { StatusParams } from "../../src/observe/subagent-status-request.ts";
import type { StatusDisplay } from "../../src/observe/subagent-status-display.ts";
import { encodeCursor } from "../../src/text/history-cursor.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import {
	childStateFixture,
	OBSERVATION_T0,
	ObservationSession,
	writeChildJobLog,
} from "../support/observation-sessions.ts";
import { resetSubagentState, setRunningSubagent } from "../support/running-subagents.ts";

const LOG_LINES = 3000;

function setup(jobOverrides: Partial<ChildJob> = {}) {
	const dir = createTestDir();
	const sessionFile = join(dir, "builder.jsonl");
	const lines = Array.from({ length: LOG_LINES }, (_, n) => `line ${n + 1}`);
	const logPath = writeChildJobLog(sessionFile, "j-3f2a", `${lines.join("\n")}\nNEEDLE done\n`);

	const running: RunningSubagent = {
		id: "a1b2",
		name: "builder",
		task: "t",
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: OBSERVATION_T0 - 60_000,
		sessionFile,
	};

	setRunningSubagent(running);
	const recorder = new ExtensionRecorder();
	registerSubagentStatusTool(recorder.api, () => true, {});
	recorder.emit({ type: "session_start", reason: "startup" }, extensionContext());
	recorder.emit({ type: "input", text: "next task", source: "interactive" }, extensionContext());
	recorder.emit({ type: "agent_start" }, extensionContext());
	const session = new ObservationSession();
	session.user("start");
	session.write(sessionFile);

	const job: ChildJob = {
		id: "j-3f2a",
		command: "npm run build &&\n  npm test",
		state: "running",
		startedAt: Date.now() - 60_000,
		logPath,
		outputAt: Date.now() - 3000,
		...jobOverrides,
	};

	writeChildStateSidecar(sessionFile, childStateFixture({ state: "idle", updatedAt: Date.now(), jobs: [job] }));

	const call = async (params: StatusParams) => {
		const tool = recorder.tools.get("subagent_status");

		if (!tool) throw new Error("not registered");
		const result = await tool.execute("c", params, undefined, undefined, toolContext({ hasUI: false, cwd: dir }));

		return {
			text: result.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
			isError: result.isError === true,
			display: displayOf(JSON.stringify(result.details ?? {})),
		};
	};

	return { call, logPath };
}

function displayOf(detailsJson: string) {
	const parsed: { display?: StatusDisplay } = JSON.parse(detailsJson);

	return parsed.display;
}

function cursorOf(text: string) {
	return /cursor: "([^"]+)"/.exec(text)?.[1];
}

void describe("subagent_status: opening a child's background job (jobs in subagent_status)", () => {
	afterEach(() => resetSubagentState());

	void it("opens a job as a line-numbered document, command first, then its log as head and tail with a cursor", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const { call, logPath } = setup();
		const result = await call({ who: "a1b2", open: "j-3f2a" });

		assert.equal(result.isError, false, result.text);
		assert.match(
			result.text,
			new RegExp(
				`^builder \\[a1b2\\] job j-3f2a · running 1m 0s · last output 3s ago · log ${logPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} · [\\d.]+ KB$`,
				"m",
			),
		);
		assert.match(result.text, /^ *1│ command:$/m);
		assert.match(result.text, /^ *2│ npm run build &&$/m);
		assert.match(result.text, /^ *3│ {3}npm test$/m);
		assert.match(result.text, /^ *4│ output:$/m);
		assert.match(result.text, /^ *5│ line 1$/m);
		assert.match(result.text, /│ NEEDLE done$/m, "the tail of the log is shown");
		assert.match(
			result.text,
			/… cut: line \d+ to the last [\d.]+ K?B of the log; the cursor below reads on from the cut/,
		);
		assert.ok(cursorOf(result.text), result.text);
	});

	void it('reads the whole log by following cursors, also under the form "job j-3f2a"', async () => {
		const { call } = setup();
		let result = await call({ who: "a1b2", open: "job j-3f2a" });
		const seen = new Set<string>();

		for (let page = 0; page < 50; page++) {
			for (const match of result.text.matchAll(/^ *(\d+)│ /gm)) seen.add(match[1]);
			const cursor = cursorOf(result.text);

			if (!cursor) break;
			// oxlint-disable-next-line no-await-in-loop -- each page continues from the cursor of the one before
			result = await call({ who: "a1b2", open: "j-3f2a", cursor });
			assert.equal(result.isError, false, result.text);
		}

		assert.equal(seen.size, LOG_LINES + 5, "every line of the document is reachable");
	});

	void it("searches a job's log with context lines", async () => {
		const { call } = setup();
		const result = await call({ who: "a1b2", open: "j-3f2a", search: "NEEDLE", context: 1 });

		assert.equal(result.isError, false, result.text);
		assert.match(result.text, new RegExp(`│ line ${LOG_LINES}\\n *\\d+│ NEEDLE done$`, "m"));
		assert.doesNotMatch(result.text, /│ line 1$/m);
	});

	void it("refuses an unknown job, naming the jobs the child lists", async () => {
		const { call } = setup();
		const result = await call({ who: "a1b2", open: "j-9999" });

		assert.equal(result.isError, true);
		assert.match(
			result.text,
			/has no job "j-9999" in its state file, which keeps its running jobs and its last 5 finished ones: it lists j-3f2a\./,
		);
	});

	void it("never reads a file that is not a job log, whatever the state file names", async () => {
		const { call } = setup({ logPath: "/etc/passwd" });
		const result = await call({ who: "a1b2", open: "j-3f2a" });

		assert.equal(result.isError, true);
		assert.match(result.text, /is not a job log path of this child/);
		assert.doesNotMatch(result.text, /root:/);
	});

	void it("refuses a step's cursor for a job and a job's cursor for a step", async () => {
		const { call } = setup();
		const first = await call({ who: "a1b2", open: "j-3f2a" });
		const cursor = cursorOf(first.text) ?? "";
		const wrong = await call({ who: "a1b2", open: "1", cursor });

		assert.equal(wrong.isError, true);
		assert.match(wrong.text, /that cursor belongs to "j-3f2a", not to "1"/);

		const stepCursor = encodeCursor({ entry: "1", line: 0, char: 0 });
		const reversed = await call({ who: "a1b2", open: "j-3f2a", cursor: stepCursor });

		assert.equal(reversed.isError, true);
		assert.match(reversed.text, /that cursor belongs to "1", not to "j-3f2a"/);
	});

	void it("says when a job's log is gone", async () => {
		const { call, logPath } = setup({ state: "exited", exitCode: 0, endedAt: Date.now() - 1000 });
		rmSync(logPath);
		const result = await call({ who: "a1b2", open: "j-3f2a" });

		assert.equal(result.isError, false, result.text);
		assert.match(result.text, /output: its log is gone/);
	});

	void it("names an opened job's title after its id in the text, and hands the title to the view", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const { call } = setup({ title: "Production build of the web bundle" });
		const result = await call({ who: "a1b2", open: "j-3f2a" });

		assert.match(
			result.text,
			/^builder \[a1b2\] job j-3f2a \(Production build of the web bundle\) · running 1m 0s · last output 3s ago · log /m,
		);
		assert.equal(
			result.display?.kind === "open" ? result.display.title : undefined,
			"Production build of the web bundle",
		);
	});

	void it("hands the TUI the job with its command as bash and the end of its log", async () => {
		const { call } = setup();
		const { display } = await call({ who: "a1b2", open: "j-3f2a" });

		assert.equal(display?.kind, "open");

		if (display?.kind !== "open") return;
		assert.deepEqual(display.step.call, { tool: "job j-3f2a", code: "npm run build &&\n  npm test", language: "bash" });
		assert.equal(display.step.state, "running");
		assert.equal(display.output?.tail, true);
		assert.equal(display.output?.lines.at(-1), "NEEDLE done");
		assert.equal(display.output?.lines.length, 400);
		assert.equal(
			display.output?.more,
			'the log has earlier lines: open it in pages, or search it: subagent_status({ who: "a1b2", open: "j-3f2a", search: "<pattern>" })',
		);
	});

	void it("points a step search, the summary and a cut job page at the exact call that searches a job's log (live status finding 1)", async () => {
		const { call } = setup();
		const searchCall = 'subagent_status({ who: "a1b2", open: "j-3f2a", search: "NEEDLE" })';
		const formCall = 'subagent_status({ who: "a1b2", open: "j-3f2a", search: "<pattern>" })';

		const stepSearch = await call({ who: "a1b2", search: "NEEDLE" });
		assert.ok(stepSearch.text.includes(searchCall), stepSearch.text);
		assert.ok(
			stepSearch.display?.kind === "steps" && stepSearch.display.notes.some((line) => line.includes(searchCall)),
			"the TUI shows the hint too",
		);

		const summary = await call({ who: "a1b2" });
		assert.match(summary.text, /^Next: .*/m);
		assert.ok(/^Next: .*/m.exec(summary.text)?.[0].includes(formCall), summary.text);

		const page = await call({ who: "a1b2", open: "j-3f2a" });
		assert.ok(page.text.includes(formCall), page.text);
	});
});
