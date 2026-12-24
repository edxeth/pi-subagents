import { CustomMessageComponent, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
	formatSubagentBatchLines,
	formatSubagentCompletionLines,
	formatTaskPreview,
	registerSubagentMessageRenderers,
} from "../../src/messaging/tool/message-renderers.ts";
import { formatSessionRef } from "../../src/observe/final-context-usage.ts";
import { renderMessageEnvelope } from "../../src/messaging/message-envelope.ts";
import type { MessageKind } from "../../src/messaging/inbox.ts";
import { ExtensionRecorder, type CustomMessageLike } from "../support/extension-recorder.ts";
import { assert, describe, it } from "../support/index.ts";
import { stripAnsi } from "../support/overlay-harness.ts";
import {
	RENDER_KEY_HINTS,
	rendererTheme,
	RENDERER_THEME_BACKGROUND,
	RENDERER_THEME_FOREGROUND,
} from "../support/theme.ts";

const theme = rendererTheme();

type RendererDetails = {
	name: string;
	agent?: string;
	status?: string;
	exitCode?: number;
	elapsed?: number;
	message?: string;
	errorMessage?: string;
	summary?: string;
	sessionFile?: string;
	contextTokens?: number;
	contextWindow?: number;
};

function customMessage(customType: string, details: RendererDetails, content = "done") {
	return {
		role: "custom",
		customType,
		content,
		display: true,
		details,
		timestamp: 1_700_000_000_000,
	} satisfies CustomMessageLike;
}

void describe("subagent message renderers", () => {
	void it("reuses final lines without repeating formatting or native layout", (t) => {
		const renderText = t.mock.method(Text.prototype, "render");
		const renderBox = t.mock.method(Box.prototype, "render");
		const recorder = new ExtensionRecorder();
		let formatCalls = 0;
		registerSubagentMessageRenderers(recorder.api, (seconds) => {
			formatCalls++;

			return `${seconds}s`;
		});

		for (const type of ["subagent_result", "subagent_ping"]) {
			const component = recorder.renderCustomMessage(
				type,
				customMessage(type, { name: "child", elapsed: 1 }, "Unicode 界 👩🏽‍💻 e\u0301 and \x1b[31mANSI\x1b[0m ".repeat(20)),
				{ expanded: true, outputPad: 1, ...RENDER_KEY_HINTS },
				theme,
			);

			assert.ok(component);
			const first = component.render(40);
			const firstFormatCalls = formatCalls;
			const firstTextCalls = renderText.mock.callCount();
			const firstBoxCalls = renderBox.mock.callCount();
			const firstTextLayout = renderText.mock.calls.at(-1)?.result;
			const firstBoxLayout = renderBox.mock.calls.at(-1)?.result;
			assert.ok(firstTextLayout);
			assert.ok(firstBoxLayout);
			assert.strictEqual(component.render(40), first, `${type} must reuse the final line array`);
			assert.equal(formatCalls, firstFormatCalls, `${type} must not reformat unchanged content`);
			assert.equal(renderText.mock.callCount(), firstTextCalls, `${type} must not rerun text layout`);
			assert.equal(renderBox.mock.callCount(), firstBoxCalls, `${type} must not rerun box layout`);
			assert.strictEqual(renderText.mock.calls.at(-1)?.result, firstTextLayout, `${type} must reuse text layout`);
			assert.strictEqual(renderBox.mock.calls.at(-1)?.result, firstBoxLayout, `${type} must reuse box backgrounds`);
			component.invalidate();
			const invalidated = component.render(40);
			assert.deepEqual(invalidated, first);
			assert.notStrictEqual(invalidated, first, "invalidation must discard the final line array");
			assert.ok(formatCalls > firstFormatCalls, "invalidation must reformat content");
			assert.notStrictEqual(
				renderText.mock.calls.at(-1)?.result,
				firstTextLayout,
				"invalidation must clear text layout",
			);
			assert.notStrictEqual(
				renderBox.mock.calls.at(-1)?.result,
				firstBoxLayout,
				"invalidation must clear box backgrounds",
			);
		}
	});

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

			const unpadded = recorder
				.renderCustomMessage(type, message, { expanded: true, outputPad: 0, ...RENDER_KEY_HINTS }, theme)
				?.render(40);

			const padded = recorder
				.renderCustomMessage(type, message, { expanded: true, outputPad: 1, ...RENDER_KEY_HINTS }, theme)
				?.render(40);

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

	void it("matches fresh layouts after narrow Unicode rendering and resizing back", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		for (const type of ["subagent_result", "subagent_ping"]) {
			for (const outputPad of [0, 1]) {
				const message = customMessage(type, { name: "child" }, "界 👩🏽‍💻 e\u0301 \x1b[31mred\x1b[0m\n".repeat(12));
				const options = { expanded: false, outputPad, ...RENDER_KEY_HINTS };
				const component = recorder.renderCustomMessage(type, message, options, theme);
				assert.ok(component);
				const original = component.render(107);

				for (const width of [3, 1, 66, 107]) {
					const fresh = recorder.renderCustomMessage(type, message, options, theme);
					assert.ok(fresh);
					assert.deepEqual(component.render(width), fresh.render(width));
				}

				assert.deepEqual(component.render(107), original);
				assert.notStrictEqual(component.render(107), original, "only the latest width's layout is retained");
			}
		}
	});

	void it("leaves the model's session footer out of a result drawn from its raw text", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		for (const timedOut of [undefined, "timeout"]) {
			const footer = formatSessionRef({ sessionFile: "/tmp/child.jsonl", timedOut });
			const message = customMessage("subagent_result", { name: "child", elapsed: 1 }, `Mapped the flow.${footer}`);
			const options = { expanded: true, outputPad: 1, ...RENDER_KEY_HINTS };
			const component = recorder.renderCustomMessage("subagent_result", message, options, theme);
			assert.ok(component);
			const shown = component.render(100).map(stripAnsi).join("\n");
			assert.match(shown, /Mapped the flow\./);
			assert.doesNotMatch(shown, /subagent_resume|Session:/);
		}
	});

	void it("names a failed child's exit and runtime once, in the header, not again above its output", () => {
		const lines = formatSubagentCompletionLines(
			{
				content: [{ type: "text", text: 'Sub-agent "child" failed after 3s (exit 2).\n\nChild output' }],
				details: { name: "child", exitCode: 2, elapsed: 3 },
			},
			{ expanded: true, ...RENDER_KEY_HINTS },
			theme,
		);

		assert.deepEqual(lines.map(stripAnsi), ["✗ child — failed (exit 2) (3s)", "Child output"]);
	});

	void it("refreshes content, details, expansion, and padding after invalidation", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		for (const type of ["subagent_result", "subagent_ping"]) {
			const details: RendererDetails = { name: "child", elapsed: 1, sessionFile: "/tmp/child.jsonl" };
			const message = customMessage(type, details, Array.from({ length: 12 }, (_, i) => `row-${i}`).join("\n"));
			const options = { expanded: false, outputPad: 1, ...RENDER_KEY_HINTS };
			const component = recorder.renderCustomMessage(type, message, options, theme);
			assert.ok(component);
			const collapsed = component.render(100).map(stripAnsi).join("\n");
			assert.doesNotMatch(collapsed, /row-11|Session:|Resume:/);
			assert.match(collapsed, /more lines/);
			options.expanded = true;
			component.invalidate();
			const expanded = component.render(100).map(stripAnsi).join("\n");
			assert.match(expanded, /row-11/);
			assert.match(expanded, /Session: \/tmp\/child.jsonl/);
			assert.match(expanded, /Resume:  pi --session \/tmp\/child.jsonl/);
			assert.doesNotMatch(expanded, /more lines/);

			message.content = "changed fallback";
			component.invalidate();
			assert.match(component.render(100).map(stripAnsi).join("\n"), /changed fallback/);
			details.name = "renamed-child";
			details.agent = "scout";
			details.elapsed = 2;
			details.summary = "changed summary";
			details.message = "changed question";
			details.contextTokens = 50_000;
			details.contextWindow = 100_000;
			component.invalidate();
			const changed = component.render(100).map(stripAnsi).join("\n");
			assert.match(changed, /renamed-child \(scout\).*\(2s\)/);
			assert.match(changed, type === "subagent_result" ? /changed summary/ : /changed question/);
			assert.doesNotMatch(changed, /changed fallback/);

			if (type === "subagent_result") assert.match(changed, /50K\/100K tokens \(50%\)/);

			for (const outputPad of [0, 2, 1]) {
				options.outputPad = outputPad;
				component.invalidate();
				const fresh = recorder.renderCustomMessage(type, message, options, theme);
				assert.ok(fresh);
				assert.deepEqual(component.render(100), fresh.render(100));
			}

			options.expanded = false;
			component.invalidate();
			assert.doesNotMatch(component.render(100).map(stripAnsi).join("\n"), /Session:|Resume:/);
		}
	});

	void it("refreshes completion status and background after invalidation", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		const statusTheme = new Theme(
			RENDERER_THEME_FOREGROUND,
			{ ...RENDERER_THEME_BACKGROUND, toolErrorBg: "#aa0000", toolSuccessBg: "#00aa00" },
			"truecolor",
		);

		const details: RendererDetails = { name: "child", exitCode: 0 };

		const component = recorder.renderCustomMessage(
			"subagent_result",
			customMessage("subagent_result", details),
			{ expanded: true, outputPad: 1, ...RENDER_KEY_HINTS },
			statusTheme,
		);

		assert.ok(component);
		const success = component.render(80);
		assert.ok(success.join("\n").includes("\x1b[48;2;0;170;0m"));
		details.exitCode = 1;
		component.invalidate();
		const failed = component.render(80);
		assert.match(failed.map(stripAnsi).join("\n"), /✗ child — failed \(exit 1\)/);
		assert.ok(failed.join("\n").includes("\x1b[48;2;170;0;0m"));
		details.exitCode = 0;
		details.errorMessage = "provider failed";
		component.invalidate();
		assert.match(component.render(80).map(stripAnsi).join("\n"), /failed \(provider\/agent error\)/);
		details.status = "cancelled";
		component.invalidate();
		assert.match(component.render(80).map(stripAnsi).join("\n"), /cancelled/);
		delete details.errorMessage;
		delete details.status;
		component.invalidate();
		assert.deepEqual(component.render(80), success);
	});

	void it("rebuilds themed text and backgrounds after invalidation", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);
		let currentTheme = rendererTheme();

		class LiveTheme extends Theme {
			override fg(color: Parameters<Theme["fg"]>[0], text: string) {
				return currentTheme.fg(color, text);
			}

			override bg(color: Parameters<Theme["bg"]>[0], text: string) {
				return currentTheme.bg(color, text);
			}
		}

		const liveTheme = new LiveTheme(RENDERER_THEME_FOREGROUND, RENDERER_THEME_BACKGROUND, "truecolor");

		const components = ["subagent_result", "subagent_ping"].map((type) => {
			const component = recorder.renderCustomMessage(
				type,
				customMessage(type, { name: "child" }),
				{ expanded: true, outputPad: 1, ...RENDER_KEY_HINTS },
				liveTheme,
			);

			assert.ok(component);

			return component;
		});

		const before = components.map((component) => component.render(80));
		currentTheme = new Theme(
			{ ...RENDERER_THEME_FOREGROUND, dim: "#112233", toolTitle: "#445566" },
			{ ...RENDERER_THEME_BACKGROUND, toolSuccessBg: "#001122", toolPendingBg: "#223300" },
			"truecolor",
		);

		for (const [index, component] of components.entries()) {
			component.invalidate();
			const after = component.render(80);
			assert.notDeepEqual(after, before[index]);
			assert.deepEqual(after.map(stripAnsi), before[index].map(stripAnsi));
			assert.ok(after.join("\n").includes("\x1b[38;2;68;85;102m"));
			assert.ok(after.join("\n").includes(index === 0 ? "\x1b[48;2;0;17;34m" : "\x1b[48;2;34;51;0m"));
			assert.deepEqual(component.render(80), after);
		}
	});

	void it("follows Pi's real custom-message lifecycle for option, details, and theme changes", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		for (const type of ["subagent_result", "subagent_ping"]) {
			const message = customMessage(
				type,
				{ name: "child" },
				Array.from({ length: 12 }, (_, i) => `row-${i}`).join("\n"),
			);

			let currentTheme = theme;

			const component = new CustomMessageComponent(message, (incoming, options) =>
				recorder.renderCustomMessage(type, incoming, { ...options, ...RENDER_KEY_HINTS }, currentTheme),
			);

			assert.doesNotMatch(component.render(100).map(stripAnsi).join("\n"), /row-11/);
			component.setExpanded(true);
			assert.match(component.render(100).map(stripAnsi).join("\n"), /row-11/);
			component.setOutputPad(0);

			const unpadded = component
				.render(100)
				.map(stripAnsi)
				.find((line) => line.includes("child"));

			assert.ok(unpadded);
			assert.equal(unpadded.startsWith(" "), false);
			component.setOutputPad(1);

			const padded = component
				.render(100)
				.map(stripAnsi)
				.find((line) => line.includes("child"));

			assert.ok(padded);
			assert.equal(padded.startsWith(" "), true);

			message.details = { name: "replacement", summary: "new summary", message: "new question" };
			component.invalidate();
			const replaced = component.render(100);
			assert.match(replaced.map(stripAnsi).join("\n"), /replacement/);
			assert.match(replaced.map(stripAnsi).join("\n"), type === "subagent_result" ? /new summary/ : /new question/);
			currentTheme = new Theme(
				{ ...RENDERER_THEME_FOREGROUND, toolTitle: "#112233" },
				RENDERER_THEME_BACKGROUND,
				"truecolor",
			);
			component.invalidate();
			const recolored = component.render(100);
			assert.notDeepEqual(recolored, replaced);
			assert.deepEqual(recolored.map(stripAnsi), replaced.map(stripAnsi));
			component.setExpanded(false);
			assert.match(component.render(100).map(stripAnsi).join("\n"), /replacement/);
		}
	});

	void it("renders expandable task previews with the host's configured expand key", () => {
		const preview = stripAnsi(
			formatTaskPreview(
				Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"),
				{
					expanded: false,
					keyHint: (keybinding, description) =>
						keybinding === "app.tools.expand" ? `alt+e ${description}` : description,
				},
				theme,
			),
		);

		assert.match(preview, /line 1\nline 2/);
		assert.match(preview, /\.\.\. \(2 more lines, alt\+e to expand\)/);
		assert.doesNotMatch(preview, /line 11/);
	});

	void it("does not character-truncate long single-line tasks", () => {
		const task = `${"a".repeat(220)} final words`;
		const preview = stripAnsi(formatTaskPreview(task, { expanded: false, ...RENDER_KEY_HINTS }, theme));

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
			{ expanded: false, ...RENDER_KEY_HINTS },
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
			{ expanded: false, ...RENDER_KEY_HINTS },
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
			{ expanded: true, ...RENDER_KEY_HINTS },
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
			{ expanded: false, ...RENDER_KEY_HINTS },
			theme,
		).map(stripAnsi);

		assert.equal(lines[0], "✓ kept-child — completed (3s)");
		assert.equal(lines[3], "✓ second-arg (scout) — completed (?)");
	});

	void it("reads details of the wrong type as absent for a single completion result", () => {
		const lines = formatSubagentCompletionLines(
			{ content: [{ type: "text", text: "raw body" }], details: { name: 7, exitCode: "0" } },
			{ expanded: false, ...RENDER_KEY_HINTS },
			theme,
		).map(stripAnsi);

		assert.equal(lines[0], "✓ subagent — completed (?)");
	});
	void it("renders a needs-attention alert with the child, the reason and the count, its options under expansion", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		const body = [
			"Subagent prober [c1] (worker) needs attention: it made the same call 4 times in a row and each one failed: flaky_probe {}.",
			"It is still running; nothing was stopped. Its own result still arrives by itself when it finishes. Choose one:",
			"- Message it once with subagent_message: name the loop and what to do instead. Do not repeat the message.",
			"- Stop it with subagent_kill, then subagent_resume it with guidance that removes the cause.",
			"- If you cannot decide, tell your own parent or the user.",
		].join("\n");

		const message: CustomMessageLike = {
			role: "custom",
			customType: "subagent_attention",
			content: body,
			display: true,
			details: { id: "c1", name: "prober", agent: "worker", reason: "same-failure", tool: "flaky_probe", count: 4 },
			timestamp: 1_700_000_000_000,
		};

		const render = (expanded: boolean) =>
			recorder
				.renderCustomMessage("subagent_attention", message, { expanded, outputPad: 0, ...RENDER_KEY_HINTS }, theme)
				?.render(200)
				.map(stripAnsi)
				.map((line) => line.trimEnd())
				.filter((line) => line.length > 0);

		const collapsed = render(false);
		const expanded = render(true);

		assert.equal(collapsed?.[0], "! prober (worker) — needs attention: failing 4x: flaky_probe");
		assert.equal(collapsed?.length, 3, "collapsed: the header, the first line and the expand hint");
		assert.ok(expanded?.some((line) => line.includes("subagent_kill")));
		assert.equal(
			recorder.renderCustomMessage(
				"subagent_attention",
				{ ...message, details: undefined },
				{ expanded: true, outputPad: 0, ...RENDER_KEY_HINTS },
				theme,
			),
			undefined,
			"a message without alert details (the stopped-alerts notice) gets Pi's default rendering",
		);
	});

	void it("renders an idle alert with the child, the silence and the command highlighted, child text escaped", () => {
		const recorder = new ExtensionRecorder();
		const highlighted: string[][] = [];

		registerSubagentMessageRenderers(
			recorder.api,
			(seconds) => `${seconds}s`,
			(code, language) => {
				highlighted.push([code, language]);

				return [code];
			},
		);

		const message: CustomMessageLike = {
			role: "custom",
			customType: "subagent_attention",
			content:
				"Subagent build\u0007er [c1] (worker): no activity for 10m (the alert limit is 10m) while it runs:\n  bash  make",
			display: true,
			details: {
				name: "build\u0007er",
				agent: "worker",
				reason: "idle",
				tool: "bash",
				args: JSON.stringify({ command: "make test \u001b[2J\nsecond line" }),
				silenceMs: 602_000,
				thresholdMs: 600_000,
			},
			timestamp: 1_700_000_000_000,
		};

		const render = (expanded: boolean) =>
			recorder
				.renderCustomMessage("subagent_attention", message, { expanded, outputPad: 0, ...RENDER_KEY_HINTS }, theme)
				?.render(200)
				.map(stripAnsi)
				.map((line) => line.trimEnd())
				.filter((line) => line.length > 0);

		const collapsed = render(false);

		assert.equal(collapsed?.[0], "! build\\u0007er (worker) — no activity 10m", "a late poll's seconds do not show");
		assert.equal(collapsed?.[1], "bash  make test \\u001b[2J");
		assert.equal(collapsed?.length, 3, "collapsed: the header, the command and the expand hint");
		assert.ok(render(true)?.some((line) => line.includes("no activity for 10m (the alert limit is 10m)")));
		assert.deepEqual(highlighted[0], ["make test \\u001b[2J", "bash"], "the escaped first line is highlighted as bash");
	});

	void it("renders a parked-child alert with the child, how long it is parked and its job count, child text escaped", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		const message: CustomMessageLike = {
			role: "custom",
			customType: "subagent_attention",
			content:
				"Subagent deploy\u0007er [c1] (worker): parked for 10m (the alert limit is 10m).\nIt finished its turn and waits for its 2 background jobs to end, so its result has not arrived:",
			display: true,
			details: {
				name: "deploy\u0007er",
				agent: "worker",
				reason: "parked",
				silenceMs: 602_000,
				thresholdMs: 600_000,
				jobIds: ["j-1", "j-2"],
			},
			timestamp: 1_700_000_000_000,
		};

		const render = (expanded: boolean) =>
			recorder
				.renderCustomMessage("subagent_attention", message, { expanded, outputPad: 0, ...RENDER_KEY_HINTS }, theme)
				?.render(200)
				.map(stripAnsi)
				.map((line) => line.trimEnd())
				.filter((line) => line.length > 0);

		const collapsed = render(false);

		assert.equal(collapsed?.[0], "! deploy\\u0007er (worker) — parked 10m, waiting for 2 background jobs");
		assert.equal(collapsed?.length, 2, "collapsed: the header and the expand hint");
		assert.ok(render(true)?.some((line) => line.includes("waits for its 2 background jobs to end")));
	});

	void it("renders a root's own-job alert compactly: how long it is parked and its job count, the text behind the expand hint", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

		const message: CustomMessageLike = {
			role: "custom",
			customType: "subagent_attention",
			content:
				"Your own background jobs: you have been parked for 1m (the alert limit is 1m).\nYou finished your turn and wait for your 1 background job to end; nothing wakes you until one ends:",
			display: true,
			details: {
				alertId: "a-1",
				reason: "own-jobs",
				sessionId: "s-1",
				silenceMs: 60_000,
				thresholdMs: 60_000,
				jobIds: ["j-1"],
				alert: 1,
				alertsPerTask: 4,
			},
			timestamp: 1_700_000_000_000,
		};

		const render = (expanded: boolean) =>
			recorder
				.renderCustomMessage("subagent_attention", message, { expanded, outputPad: 0, ...RENDER_KEY_HINTS }, theme)
				?.render(200)
				.map(stripAnsi)
				.map((line) => line.trimEnd())
				.filter((line) => line.length > 0);

		const collapsed = render(false);

		assert.equal(collapsed?.[0], "! Your background jobs — parked 1m, waiting for 1 background job");
		assert.equal(collapsed?.length, 2, "collapsed: the header and the expand hint");
		assert.ok(render(true)?.some((line) => line.includes("nothing wakes you until one ends")));
	});

	void it("shows a received message as its sender and its body, not the envelope the model reads", () => {
		const text = renderedIncoming(incomingMessage("note", "Use the v2 schema."));

		assert.match(text, /Message received from scout \(worker\)/);
		assert.ok(text.includes("Use the v2 schema."), text);
		assert.doesNotMatch(text, /m-1a2b3c4d|From your child|not from the user|· note/);
	});

	void it("shows the whole text the model read when the sender's text holds the runtime's lines", () => {
		const forwarded = renderMessageEnvelope(
			{
				id: "m-00000001",
				kind: "note",
				body: "x",
				replyTo: undefined,
				sentAt: 1,
				from: { inbox: "/i", name: "a", agent: "b", cwd: "/repo" },
			},
			"/repo",
			{ relation: "child", id: "c0ffee01" },
		);

		const text = renderedIncoming(incomingMessage("note", `See:\n\n${forwarded}`));

		assert.match(text, /Message m-1a2b3c4d from your child scout/);
		assert.ok(text.includes(forwarded.split("\n").at(-1) ?? "?"), text);
	});

	void it("names a received question and a reply by what they are", () => {
		assert.match(renderedIncoming(incomingMessage("question", "Kill descendants?")), /Question received from scout/);
		assert.match(renderedIncoming(incomingMessage("note", "Yes.", "m-00000001")), /Reply received from scout/);
		assert.match(
			renderedIncoming(incomingMessage("question", "Which one?", "m-00000001")),
			/Question received from scout/,
		);
	});
});

function incomingMessage(kind: MessageKind, body: string, replyTo?: string) {
	const from = { inbox: "/s/scout.jsonl.inbox", name: "scout", agent: "worker", cwd: "/repo" };

	const content = renderMessageEnvelope({ id: "m-1a2b3c4d", kind, body, replyTo, sentAt: 1, from }, "/repo", {
		relation: "child",
		id: "c0ffee01",
		path: "root/scout",
	});

	return {
		role: "custom",
		customType: "subagent_message",
		content,
		display: true,
		details: { letterId: "m-1a2b3c4d", kind, relation: "child", from: { name: "scout", agent: "worker" }, replyTo },
		timestamp: 1_700_000_000_000,
	} satisfies CustomMessageLike;
}

function renderedIncoming(message: CustomMessageLike) {
	const recorder = new ExtensionRecorder();
	registerSubagentMessageRenderers(recorder.api, (seconds) => `${seconds}s`);

	const component = recorder.renderCustomMessage(
		"subagent_message",
		message,
		{ expanded: true, outputPad: 1, ...RENDER_KEY_HINTS },
		theme,
	);

	assert.ok(component);

	return component
		.render(400)
		.map((line) => stripAnsi(line).replace(/\s+$/, ""))
		.join("\n")
		.trim();
}
