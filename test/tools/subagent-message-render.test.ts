import type { AgentToolResult, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { plainReceiptState } from "../../src/runtime/receipt-state.ts";
import {
	registerSubagentMessageToolRenderer,
	subagentMessageRenderers,
} from "../../src/tools/subagent-message-render.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { stripAnsi } from "./overlay-harness.ts";
import { assert, describe, it } from "../support/index.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../support/theme.ts";

const theme: Theme = rendererTheme();

interface MessageArgs {
	to: string;
	message: string;
	kind?: string;
	reply_to?: string;
}

const ARGS: MessageArgs = { to: "scout", message: `${"x".repeat(120)}\nsecond line` };

/** A render context like the TUI hands tool renderers. */
function context(args: MessageArgs, isError = false, expanded = false) {
	return {
		args,
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent: undefined,
		state: undefined,
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded,
		showImages: false,
		isError,
		durationMs: undefined,
		outputPad: 1,
		...RENDER_KEY_HINTS,
	};
}

/** The plain text a rendered component shows, ANSI stripped and line padding removed. */
function shown(component: Component): string {
	return component
		.render(400)
		.map((line) => stripAnsi(line).replace(/\s+$/, ""))
		.join("\n")
		.trim();
}

function call(args: MessageArgs, isError = false): string {
	return shown(subagentMessageRenderers.renderCall(args, theme, context(args, isError)));
}

function receipt(result: AgentToolResult<unknown>, isError = false): string {
	const options: ToolRenderResultOptions = { expanded: false, isPartial: false };

	return shown(subagentMessageRenderers.renderResult({ ...result, isError }, options, theme, context(ARGS, isError)));
}

void describe("subagent_message as the parent's TUI shows it", () => {
	void it("shows the whole message, not its first 80 characters", () => {
		const text = call(ARGS);

		assert.ok(text.includes("x".repeat(120)), text);
		assert.ok(text.includes("second line"), text);
	});

	void it("collapses a long message to its first 4 lines with the host's expand key", () => {
		const text = call({ to: "scout", message: ["1", "2", "3", "4", "5", "6"].join("\n") });

		assert.ok(text.includes("4"), text);
		assert.ok(!text.includes("5"), text);
		assert.match(text, /2 more lines, ctrl\+o to expand/);
	});

	void it("calls a question a question, also when it answers an earlier message", () => {
		assert.match(
			call({ to: "parent", kind: "question", reply_to: "m-00000001", message: "Which one?" }),
			/Question sent to parent/,
		);
		assert.match(
			call({ to: "parent", kind: "note", reply_to: "m-00000001", message: "This one." }),
			/Reply sent to parent/,
		);
	});

	void it("draws the tool in every session that loads the extension, a child's whose tool has no renderers included", () => {
		const recorder = new ExtensionRecorder();
		registerSubagentMessageToolRenderer(recorder.api);
		const [resolve] = recorder.toolRendererResolvers;
		const other = {};

		assert.ok(resolve);
		assert.equal(
			resolve("subagent_message", () => undefined),
			subagentMessageRenderers,
		);
		assert.equal(
			resolve("bash", () => other),
			other,
		);
	});

	void it("shows the outcome of a child's question to its parent", () => {
		const state = "running bash for 12s";

		const live = receipt({
			content: [
				{
					type: "text",
					text: `Accepted by parent (${state}). Message id: m-1a2b3c4d. Your question is open: keep working.`,
				},
			],
			details: { verdict: "accepted", messageId: "m-1a2b3c4d", to: "parent", kind: "question", state },
		});

		const ended = receipt({
			content: [{ type: "text", text: "Your parent cannot answer while you run: end your run now." }],
			details: { verdict: "needs-input", messageId: "m-1a2b3c4d", to: "parent", kind: "question" },
		});

		const refusal = "Refused: you already have an open question m-00000001.";

		const refused = receipt({
			content: [{ type: "text", text: refusal }],
			details: { verdict: "refused", to: "parent", kind: "question" },
		});

		assert.ok(live.includes(plainReceiptState(state)), live);
		assert.doesNotMatch(live, /Your question is open/);
		assert.match(ended, /Needs input/);
		assert.ok(refused.includes(`✗ ${refusal}`), refused);
	});

	void it("says the message was not sent when the tool refused it", () => {
		assert.match(call(ARGS, true), /not sent to scout/);
		assert.doesNotMatch(call(ARGS), /not sent/);
	});

	void it("names a delivered message's receiver state in plain words, without the receiver's name or the message id again", () => {
		const state = "idle; this request starts a turn";

		const text = receipt({
			content: [{ type: "text", text: `Accepted by scout (${state}). Message id: m-1a2b3c4d.` }],
			details: { verdict: "accepted", messageId: "m-1a2b3c4d", text: "", state, to: "scout", kind: "request" },
		});

		assert.match(text, /Delivered/);
		assert.ok(text.includes(plainReceiptState(state)), text);
		assert.doesNotMatch(text, /m-1a2b3c4d|scout/);
	});

	void it("shows a queued message without its id", () => {
		const text = receipt({
			content: [{ type: "text", text: "Queued for scout: no receipt yet. Message id: m-1a2b3c4d." }],
			details: { verdict: "queued", messageId: "m-1a2b3c4d", text: "", to: "scout", kind: "note" },
		});

		assert.match(text, /Queued: no receipt yet/);
		assert.doesNotMatch(text, /m-1a2b3c4d|scout/);
	});

	void it("shows the receiver's reason for a dropped message", () => {
		const reason = "the header lines come to more than 512 bytes";

		const text = receipt({
			content: [{ type: "text", text: `Dropped by scout: ${reason}.` }],
			details: { verdict: "dropped", messageId: "m-1a2b3c4d", text: "", reason, to: "scout", kind: "note" },
		});

		assert.ok(text.includes(reason), text);
		assert.doesNotMatch(text, /Dropped by scout/);
	});

	void it("reads the state and the reason of receipts saved before they had their own fields from their text", () => {
		const state = "running bash for 12s";

		const delivered = receipt({
			content: [{ type: "text", text: `Accepted by scout (${state}). Message id: m-1a2b3c4d.` }],
			details: { verdict: "accepted", messageId: "m-1a2b3c4d", text: "", to: "scout", kind: "note" },
		});

		const dropped = receipt({
			content: [{ type: "text", text: "Dropped by scout: a rule refused it." }],
			details: { verdict: "dropped", messageId: "m-1a2b3c4d", text: "", to: "scout", kind: "note" },
		});

		assert.ok(delivered.includes(plainReceiptState(state)), delivered);
		assert.match(dropped, /Dropped: a rule refused it$/);
		assert.doesNotMatch(`${delivered}\n${dropped}`, /scout|m-1a2b3c4d/);
	});

	void it("keeps the words of an accepted receipt whose state it cannot read", () => {
		const text = "Accepted by scout in an unknown shape.";

		const shownText = receipt({
			content: [{ type: "text", text }],
			details: { verdict: "accepted", messageId: "m-1a2b3c4d", text: "", to: "scout", kind: "note" },
		});

		assert.ok(shownText.includes(text), shownText);
	});

	void it("shows a refusal as the tool wrote it", () => {
		const refusal = "Refused: scout (a7f3) has ended, so no message reaches it.";

		assert.ok(receipt({ content: [{ type: "text", text: refusal }], details: undefined }, true).includes(refusal));
	});
});
