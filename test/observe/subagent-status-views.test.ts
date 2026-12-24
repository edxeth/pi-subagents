import { writeChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { registerSubagentStatusTool } from "../../src/observe/subagent-status-tool.ts";
import type { StatusParams } from "../../src/observe/subagent-status-request.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import {
	childStateFixture,
	OBSERVATION_T0,
	ObservationSession,
	textBlock,
	toolCallBlock,
} from "../support/observation-sessions.ts";

function setup() {
	const sessionFile = join(createTestDir(), "scout.jsonl");

	const running: RunningSubagent = {
		id: "a1b2",
		name: "auth-scout",
		task: "t",
		agent: "scout",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: OBSERVATION_T0 - 60_000,
		sessionFile,
	};

	setRunningSubagentForTest(running);
	const recorder = new ExtensionRecorder();
	registerSubagentStatusTool(recorder.api, () => true, {});
	recorder.emit({ type: "session_start", reason: "startup" }, extensionContext());
	recorder.emit({ type: "input", text: "next task", source: "interactive" }, extensionContext());
	recorder.emit({ type: "agent_start" }, extensionContext());
	const session = new ObservationSession();
	const kept = session.user("start");
	session.assistant([toolCallBlock("c1", "bash", { command: "cat big.log" })]);
	session.toolResultWith("c1", "bash", [
		textBlock(`${Array.from({ length: 400 }, (_, n) => `row ${n}`).join("\n")}\n${"q".repeat(30_000)}NEEDLE\u001b`),
		{ type: "image", data: "A".repeat(1600), mimeType: "image/png" },
	]);
	session.moveLeaf(kept);
	session.user("abandoned later? no: this is the branch");
	session.write(sessionFile);
	writeChildStateSidecar(sessionFile, childStateFixture());

	const call = async (params: StatusParams) => {
		const tool = recorder.tools.get("subagent_status");

		if (!tool) throw new Error("not registered");

		const result = await tool.execute(
			"c",
			params,
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		return {
			text: result.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
			isError: result.isError === true,
		};
	};

	return call;
}

function cursorOf(text: string) {
	return /cursor: "([^"]+)"/.exec(text)?.[1];
}

void describe("subagent_status views and their closed combination table (plan 3.1)", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("answers the old detail form with an error that shows the new forms", async () => {
		const call = setup();

		for (const params of [
			{ who: "a1b2", detail: "steps" },
			{ who: "a1b2", limit: 5 },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one call per form, each asserted on its own
			const result = await call(params);
			assert.equal(result.isError, true);
			assert.match(result.text, /no "detail" or "limit" argument any more: detail "status" is \{ who \}/);
			assert.match(result.text, /^Valid forms of subagent_status, one view per call:$/m);
		}
	});

	void it("refuses every combination outside the table and accepts every row of it", async () => {
		const call = setup();

		const refused: StatusParams[] = [
			{ steps: "-5" },
			{ who: "a1b2", steps: "-5", open: "2" },
			{ who: "a1b2", cursor: "x" },
			{ who: "a1b2", context: 2 },
			{ who: "a1b2", open: "2", context: 2 },
			{ who: "a1b2", steps: "-5", cursor: "x" },
			{ who: "a1b2", export: true, steps: "-5" },
			{ who: "a1b2", steps: "nope" },
			{ who: "a1b2", open: "two" },
			{ who: "a1b2", search: "a(b" },
			{ who: "a1b2", open: "2", cursor: "garbage" },
		];

		const accepted: StatusParams[] = [
			{},
			{ who: "a1b2" },
			{ who: "a1b2", steps: "-5" },
			{ who: "a1b2", search: "row" },
			{ who: "a1b2", steps: "1-3", search: "row" },
			{ who: "a1b2", open: "2" },
			{ who: "a1b2", open: "2", search: "row 1\\b", context: 1 },
		];

		for (const params of refused) {
			// oxlint-disable-next-line no-await-in-loop -- one call per form
			assert.equal((await call(params)).isError, true, JSON.stringify(params));
		}

		for (const params of accepted) {
			// oxlint-disable-next-line no-await-in-loop -- one call per form
			const result = await call(params);
			assert.equal(result.isError, false, `${JSON.stringify(params)}: ${result.text}`);
		}
	});

	void it("opens a step as head and tail with an image placeholder, escaped control characters, and a cursor that reads inside a long line", async () => {
		const call = setup();
		const opened = await call({ who: "a1b2", open: "2" });

		assert.match(
			opened.text,
			/^auth-scout \[a1b2\] entry 2: tool bash \{"command":"cat big\.log"\} → ok, .* · complete · abandoned: off the active branch · 405 lines, /m,
		);
		assert.match(opened.text, /^ {2}1│ arguments:$/m);
		assert.match(
			opened.text,
			/^… cut: line \d+ \(from char \d+\) to line 404 \(to char \d+\); the cursor below reads on from the cut$/m,
		);
		assert.match(opened.text, /NEEDLE\\u001b$/m);
		assert.match(opened.text, /^405│ \[image, 1\.2 KB, png\]$/m);
		let cursor = cursorOf(opened.text);
		let pages = 0;
		let sawLongLineContinue = false;

		while (cursor) {
			// oxlint-disable-next-line no-await-in-loop -- each page names the next cursor
			const page = await call({ who: "a1b2", open: "2", cursor });
			sawLongLineContinue ||= /^404│ …q/m.test(page.text);
			cursor = cursorOf(page.text);
			pages++;
		}

		assert.ok(pages >= 2);
		assert.ok(sawLongLineContinue, "a page starts inside the 30 KB line");
	});

	void it("searches one step: matching lines with context, a window with a cursor in a long line", async () => {
		const call = setup();
		const rows = await call({ who: "a1b2", open: "2", search: "^row 7$", context: 1 });

		assert.match(rows.text, /^ 10│ row 6\n 11│ row 7\n 12│ row 8$/m);
		const window = await call({ who: "a1b2", open: "2", search: "NEEDLE" });
		assert.match(window.text, /^404│ …q+NEEDLE\\u001b {2}\[cursor "[^"]+" reads on from here\]$/m);
		assert.doesNotMatch(
			window.text,
			/may have been missed/,
			"a pattern that stays within the 1 KB around each piece is never missed (F5)",
		);
	});

	void it("names an unknown step and an abandoned step", async () => {
		const call = setup();
		const unknown = await call({ who: "a1b2", open: "9" });

		assert.equal(unknown.isError, true);
		assert.match(unknown.text, /has no entry "9": its entries are 1 to 3/);
		assert.match((await call({ who: "a1b2", open: "2" })).text, /· abandoned: off the active branch ·/);
	});
});
