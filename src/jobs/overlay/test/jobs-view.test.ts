import { type CustomMessageLike, ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../../test/support/theme.ts";
import { OPERATOR_MESSAGE_TYPE } from "../job-message-route.ts";
import { registerJobsView } from "../jobs-view.ts";
import { hasControlCharacters, withoutStyles } from "./jobs-overlay.fixture.ts";

void describe("the operator's message about a job in the chat", () => {
	void it("draws the id and the text from the saved details as plain text, keeping only the text's newlines", () => {
		const recorder = new ExtensionRecorder();
		const esc = "\u001b";

		registerJobsView(recorder.api, () => []);

		const message = {
			role: "custom",
			customType: OPERATOR_MESSAGE_TYPE,
			content: "body",
			display: true,
			details: { id: `j-01${esc}]0;owned\u0007`, text: `line one${esc}[2J\r\nline two\u202e` },
			timestamp: 1_700_000_000_000,
		} satisfies CustomMessageLike;

		const drawn = recorder
			.renderCustomMessage(
				OPERATOR_MESSAGE_TYPE,
				message,
				{ expanded: true, outputPad: 0, ...RENDER_KEY_HINTS },
				rendererTheme(),
			)
			?.render(60)
			.map(withoutStyles)
			.join("\n");

		assert.ok(drawn !== undefined);
		assert.equal(hasControlCharacters(drawn), false, drawn);
		assert.match(drawn, /line one *\n *line two/);
	});
});
