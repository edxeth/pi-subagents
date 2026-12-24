import type { AgentToolResult, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import {
	movedState,
	movingState,
	NOTE_DELIVERED,
	notMovedState,
	SILENT_DELIVERY,
	unconfirmedState,
} from "../../receipt-state.ts";
import { subagentMessageRenderers } from "../subagent-message-render.ts";
import { stripAnsi } from "../../../../test/support/overlay-harness.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../../test/support/theme.ts";

const theme: Theme = rendererTheme();

const ARGS = { to: "scout", message: "move it", kind: "background" };

function context(isError: boolean) {
	return {
		args: ARGS,
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError,
		durationMs: undefined,
		outputPad: 1,
		...RENDER_KEY_HINTS,
	};
}

function raw(result: AgentToolResult<unknown>, isError = false) {
	const options: ToolRenderResultOptions = { expanded: false, isPartial: false };

	return subagentMessageRenderers
		.renderResult({ ...result, isError }, options, theme, context(isError))
		.render(400)
		.join("\n");
}

function shown(result: AgentToolResult<unknown>, isError = false) {
	return stripAnsi(raw(result, isError)).replace(/\s+/g, " ").trim();
}

function accepted(state: string, text = "Move asked of scout.") {
	return {
		content: [{ type: "text" as const, text }],
		details: { verdict: "accepted", messageId: "m-1a2b3c4d", text: "", state, to: "scout", kind: "background" },
	};
}

void describe("subagent_message: the row of a background move shows only what was established (review F5)", () => {
	void it("never paints the receiver's provisional moving state as delivered and moving", () => {
		const text = shown(accepted(movingState([{ name: "bash", startedAt: 0 }], 4000)));

		assert.doesNotMatch(text, /Delivered|moves its bash call|reads it now/, text);
		assert.match(text, /Not confirmed/);
	});

	void it("shows the move's verdict apart from what was delivered", () => {
		assert.match(
			shown(accepted(movedState("j-3f2a", NOTE_DELIVERED))),
			/^✓ Moved · .*job j-3f2a; the note is delivered/,
		);
		assert.match(
			shown(accepted(unconfirmedState(SILENT_DELIVERY))),
			/^\? Not confirmed · the move is not confirmed; nothing delivered: the letter had no text$/,
		);

		const silent = shown(accepted(notMovedState("it was not running a call", SILENT_DELIVERY)));

		assert.match(silent, /^✗ Not moved · nothing moved: it was not running a call; nothing delivered/);
		assert.doesNotMatch(silent, /Delivered/);
	});
});

void describe("subagent_message: a move refusal from a child reaches the TUI row only through the operator-safe boundary (review F4)", () => {
	const hostile = "make \u001b]0;owned\u0007\u001b[2J\u202eevil\u2066 \u009b31m";

	void it("escapes them in the receipt state, the dropped reason and the result text", () => {
		const rows = [
			raw(accepted(notMovedState(`1 bash calls run: ${hostile} (3s)`, hostile))),
			raw(accepted(unconfirmedState(hostile))),
			raw({
				content: [{ type: "text", text: `Dropped by scout: ${hostile}.` }],
				details: {
					verdict: "dropped",
					messageId: "m-1a2b3c4d",
					text: "",
					reason: hostile,
					to: hostile,
					kind: "background",
				},
			}),
			raw({ content: [{ type: "text", text: `Nothing moved in scout: ${hostile}.` }], details: undefined }),
			raw({ content: [{ type: "text", text: hostile }], details: undefined }, true),
		];

		for (const row of rows) {
			assert.ok(!row.includes("\u001b]0;"), JSON.stringify(row));
			assert.ok(!row.includes("\u001b[2J"), JSON.stringify(row));
			assert.ok(!/[\u202e\u2066\u009b]/.test(row), JSON.stringify(row));
		}
	});

	void it("escapes them in the receiver's name the header draws", () => {
		const header = subagentMessageRenderers
			.renderCall({ ...ARGS, to: hostile }, theme, context(false))
			.render(400)
			.join("\n");

		assert.ok(!header.includes("\u001b]0;"), JSON.stringify(header));
		assert.ok(!/[\u202e\u2066]/.test(header), JSON.stringify(header));
	});
});
