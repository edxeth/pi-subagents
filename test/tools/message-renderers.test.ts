import {
	formatSubagentBatchLines,
	formatSubagentCompletionLines,
	formatTaskPreview,
	registerSubagentMessageRenderers,
} from "../../src/tools/message-renderers.ts";
import { ExtensionRecorder, type CustomMessageLike } from "../support/index.ts";
import { assert, describe, it } from "../support/index.ts";
import { stripAnsi } from "./overlay-harness.ts";
import { rendererTheme } from "../support/theme.ts";

const theme = rendererTheme();

/** The renderer details the tests feed: completion or ping payloads. */
type RendererDetails = { name: string; status?: string; exitCode?: number; elapsed?: number; message?: string };

/** A complete custom message whose details carry the given renderer payload. */
function customMessage(customType: string, details: RendererDetails, content = "done"): CustomMessageLike {
	return { role: "custom", customType, content, display: true, details, timestamp: 1_700_000_000_000 };
}

void describe("subagent message renderers", () => {
	void it("honors Pi output padding for custom result and ping messages", async () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		const cases = [
			{
				type: "subagent_result",
				message: customMessage("subagent_result", { name: "child", status: "completed", exitCode: 0, elapsed: 1 }),
			},
			{
				type: "subagent_ping",
				message: customMessage("subagent_ping", { name: "child", message: "help", elapsed: 1 }, "help"),
			},
		];

		for (const { type, message } of cases) {
			const renderer = recorder.messageRenderers.get(type);
			assert.ok(renderer, `${type} renderer must be registered`);

			const unpadded = recorder.renderCustomMessage(type, message, { expanded: true, outputPad: 0 }, theme)?.render(40);
			const padded = recorder.renderCustomMessage(type, message, { expanded: true, outputPad: 1 }, theme)?.render(40);
			assert.ok(unpadded);
			assert.ok(padded);

			const marker = type === "subagent_ping" ? "?" : "✓";
			const unpaddedContent = unpadded.map(stripAnsi).find((line) => line.trim().startsWith(marker));
			const paddedContent = padded.map(stripAnsi).find((line) => line.trim().startsWith(marker));

			assert.ok(unpaddedContent);
			assert.ok(paddedContent);
			assert.equal(unpaddedContent.startsWith(" "), false);
			assert.equal(paddedContent.startsWith(" "), true);
		}
	});

	void it("renders expandable task previews with the native tool expand hint", () => {
		const preview = stripAnsi(
			formatTaskPreview(
				Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"),
				{ expanded: false },
				theme,
			),
		);

		assert.match(preview, /line 1\nline 2/);
		assert.match(preview, /\.\.\. \(2 more lines,.*to expand\)/);
		assert.doesNotMatch(preview, /line 11/);
	});

	void it("does not character-truncate long single-line tasks", () => {
		const task = `${"a".repeat(220)} final words`;
		const preview = stripAnsi(formatTaskPreview(task, { expanded: false }, theme));

		assert.match(preview, /final words/);
		assert.doesNotMatch(preview, /more chars/);
	});

	void it("renders multi-child subagent batches with response truncation", () => {
		const lines = formatSubagentBatchLines(
			{
				content: [{ type: "text", text: "ignored raw content" }],
				details: {
					status: "batch",
					children: [
						{
							name: "magician-anarcho-communism",
							agent: "magician",
							status: "completed",
							exitCode: 0,
							elapsed: 12,
							summary: Array.from({ length: 12 }, (_, index) => `result ${index + 1}`).join("\n"),
						},
					],
				},
			},
			{
				children: [
					{
						name: "magician-anarcho-communism",
						agent: "magician",
						task: Array.from({ length: 11 }, (_, index) => `task ${index + 1}`).join("\n"),
					},
				],
			},
			{ expanded: false },
			theme,
		).map(stripAnsi);

		assert.equal(lines[0], "✓ magician-anarcho-communism (magician) — completed (12s)");
		assert.deepEqual(lines.slice(1, 11), [
			"result 1",
			"result 2",
			"result 3",
			"result 4",
			"result 5",
			"result 6",
			"result 7",
			"result 8",
			"result 9",
			"result 10",
		]);
		assert.match(lines[11], /\.\.\. \(2 more lines,.*to expand\)/);
		assert.doesNotMatch(lines.join("\n"), /Task:|Response:|task 1/);
	});

	void it("renders completed subagent tool results with summary and expandable tail", () => {
		const lines = formatSubagentCompletionLines(
			{
				content: [
					{
						type: "text",
						text: 'Sub-agent "astronaut" completed (exit code 0).\n\nignored fallback',
					},
				],
				details: {
					name: "astronaut",
					agent: "astronaut",
					status: "completed",
					exitCode: 0,
					elapsed: 7,
					summary: ["result", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n"),
				},
			},
			{ expanded: false },
			theme,
		).map(stripAnsi);

		assert.equal(lines[0], "✓ astronaut (astronaut) — completed (7s)");
		assert.deepEqual(lines.slice(1, 11), ["result", "a", "b", "c", "d", "e", "f", "g", "h", "i"]);
		assert.match(lines[11], /\.\.\. \(1 more lines,.*to expand\)/);
	});

	void it("does not render no-session context metadata as child summary text", () => {
		const lines = formatSubagentCompletionLines(
			{
				content: [
					{
						type: "text",
						text:
							'Sub-agent "astronaut" completed (7s).\n\nresult\n\n' +
							"Sub-agent context: 145K/200K tokens (72%) used at finish.",
					},
				],
				details: {
					name: "astronaut",
					status: "completed",
					exitCode: 0,
					elapsed: 7,
				},
			},
			{ expanded: true },
			theme,
		).map(stripAnsi);

		assert.deepEqual(lines, ["✓ astronaut — completed (7s)", "result"]);
	});

	void it("renders a batch child whose details have the wrong type from the launch arguments instead of skipping it", () => {
		const lines = formatSubagentBatchLines(
			{
				content: [{ type: "text", text: "ignored" }],
				details: {
					status: "batch",
					children: [
						{ name: "kept-child", status: "completed", exitCode: 0, elapsed: 3, summary: "fine" },
						{ name: 42, elapsed: "slow", summary: ["not text"] },
					],
				},
			},
			{ children: [{ name: "first-arg" }, { name: "second-arg", agent: "scout" }] },
			{ expanded: false },
			theme,
		).map(stripAnsi);

		assert.equal(lines[0], "✓ kept-child — completed (3s)");
		assert.equal(lines[3], "✓ second-arg (scout) — completed (?)");
	});

	void it("reads details of the wrong type as absent for a single completion result", () => {
		const lines = formatSubagentCompletionLines(
			{ content: [{ type: "text", text: "raw body" }], details: { name: 7, exitCode: "0" } },
			{ expanded: false },
			theme,
		).map(stripAnsi);

		assert.equal(lines[0], "✓ subagent — completed (?)");
	});
});
