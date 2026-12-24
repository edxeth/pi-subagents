import * as fc from "fast-check";
import {
	chargeObservationBytes,
	OBSERVATION_CALL_BYTES,
	OBSERVATION_RUN_BYTES,
} from "../../src/observe/observation-ledger.ts";
import { writeChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { registerSubagentStatusTool } from "../../src/observe/subagent-status-tool.ts";
import type { StatusParams } from "../../src/observe/subagent-status-request.ts";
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

const MIN_ALLOWANCE = 4096;

const documentPiece = fc.oneof(
	fc.string({ unit: "grapheme", maxLength: 40 }),
	fc.string({ unit: fc.constantFrom("a", "…", "\u0000", "\u001b", "\r", "\t", "é", "😀", "\u0085"), maxLength: 60 }),
	fc.integer({ min: 1, max: 40_000 }).map((length) => "x😀\u0007…".repeat(length).slice(0, length)),
);

function escapedOracle(text: string) {
	let out = "";

	for (const char of text) {
		const code = char.charCodeAt(0);

		if (char === "\r") out += "\\r";
		else if ((code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) {
			out += `\\u${code.toString(16).padStart(4, "0")}`;
		} else out += char;
	}

	return out;
}

let runs = 0;

function observedChild(output: string) {
	runs++;
	const sessionFile = join(createTestDir(), "child.jsonl");
	const session = new ObservationSession();
	session.assistant([toolCallBlock("c1", "bash", { command: "cat log" })]);
	session.toolResultWith("c1", "bash", [textBlock(output)]);
	session.write(sessionFile);
	writeChildStateSidecar(sessionFile, childStateFixture());
	setRunningSubagentForTest({
		id: `child${runs}`,
		name: `child-${runs}`,
		task: "t",
		agent: "scout",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: OBSERVATION_T0 - 60_000,
		sessionFile,
	});

	return `child${runs}`;
}

interface Shown {
	line: number;
	text: string;
}

function shownLines(lines: string[]) {
	return lines.flatMap((line) => {
		const numbered = /^ *(\d+)│ ([^]*)$/.exec(line);

		return numbered ? [{ line: Number(numbered[1]) - 1, text: numbered[2] } satisfies Shown] : [];
	});
}

function rebuilt(pieces: Shown[], total: number) {
	const lines: string[] = Array.from({ length: total }, () => "");
	const seen = new Set<number>();

	for (const [at, piece] of pieces.entries()) {
		let text = piece.text;
		const continues = seen.has(piece.line);
		const continued = pieces[at + 1]?.line === piece.line;

		if (continues) {
			assert.ok(text.startsWith("…"), `a piece inside line ${piece.line + 1} is marked`);
			text = text.slice(1);
		}

		if (continued) {
			assert.ok(text.endsWith("…"), `a cut piece of line ${piece.line + 1} is marked`);
			text = text.slice(0, -1);
		}

		seen.add(piece.line);
		lines[piece.line] += text;
	}

	assert.equal(seen.size, total, "every line was shown");

	return lines;
}

void describe("opening a step through subagent_status (plan 3.3)", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("following the cursors it hands out shows every character of the step, escaped, and no result exceeds the call cap or what the run has left", async () => {
		const recorder = new ExtensionRecorder();
		registerSubagentStatusTool(recorder.api, () => true, {});
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext());
		const tool = recorder.tools.get("subagent_status");

		if (!tool) throw new Error("not registered");
		const context = toolContext({ hasUI: false, cwd: process.cwd() });

		await fc.assert(
			fc.asyncProperty(
				fc.array(documentPiece, { minLength: 1, maxLength: 60 }),
				fc.array(fc.integer({ min: 0, max: OBSERVATION_RUN_BYTES - MIN_ALLOWANCE - 1 }), {
					minLength: 1,
					maxLength: 8,
				}),
				async (pieces, spent) => {
					const output = pieces.join("\n");
					const who = observedChild(output);
					const document = ["arguments:", "command: cat log", "output:", ...output.split("\n")];
					const shown: Shown[] = [];
					let tail: Shown[] = [];
					let cursor: string | undefined;

					for (let calls = 0; ; calls++) {
						assert.ok(calls < 2000, "the cursor chain ends");
						recorder.emit({ type: "agent_start" }, extensionContext());
						const before = spent[calls % spent.length];
						chargeObservationBytes(before);
						const allowance = Math.min(OBSERVATION_CALL_BYTES, OBSERVATION_RUN_BYTES - before);
						const params: StatusParams = cursor === undefined ? { who, open: "1" } : { who, open: "1", cursor };
						// oxlint-disable-next-line no-await-in-loop -- each page names the next cursor
						const result = await tool.execute("c", params, undefined, undefined, context);
						const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
						const bytes = Buffer.byteLength(text);

						assert.notEqual(result.isError, true, text.slice(0, 500));
						assert.ok(bytes <= allowance, `${bytes} bytes with ${allowance} left`);
						const lines = text.split("\n");
						const cut = lines.findIndex((line) => line.startsWith("… cut: line "));

						if (cursor === undefined && cut >= 0) {
							shown.push(...shownLines(lines.slice(0, cut)));
							tail = shownLines(lines.slice(cut + 1));
						} else {
							shown.push(...shownLines(lines));
						}

						cursor = /cursor: "([^"]+)"/.exec(text)?.[1];

						if (cursor === undefined) break;
					}

					const expected = document.map(escapedOracle);
					assert.deepEqual(rebuilt(shown, document.length), expected);

					for (const [at, piece] of tail.entries()) {
						const whole = expected[piece.line];
						const partial = at === 0 && piece.text.startsWith("…") && whole.endsWith(piece.text.slice(1));
						assert.ok(piece.text === whole || partial, `tail line ${piece.line + 1} is the end of the document`);
					}
				},
			),
			{ numRuns: 40 },
		);
	});
});
