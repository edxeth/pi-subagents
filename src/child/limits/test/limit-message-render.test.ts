import { assert, describe, it } from "../../../../test/support/index.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../../test/support/theme.ts";
import { registerLimitMessageRenderer } from "../limit-message-render.ts";
import { LIMIT_MESSAGE_TYPE, limitMessage } from "../limit-message.ts";

void describe("the card of a limit message", () => {
	void it("shows the headline and the command collapsed, and the agent's text expanded, without terminal control characters", () => {
		const recorder = new ExtensionRecorder();

		registerLimitMessageRenderer(recorder.api, (code) => [code]);

		const message = {
			role: "custom" as const,
			timestamp: 0,
			...limitMessage("What the agent reads.\u001b[2J", {
				limit: "idle",
				headline: "command moved to the background after 10m",
				commands: ["npm test\u001b[2J"],
			}),
		};

		const drawn = (expanded: boolean) =>
			recorder
				.renderCustomMessage(
					LIMIT_MESSAGE_TYPE,
					message,
					{ expanded, outputPad: 1, ...RENDER_KEY_HINTS },
					rendererTheme(),
				)
				?.render(100)
				.join("\n") ?? "";

		assert.match(drawn(false), /Idle limit.*command moved to the background after 10m/);
		assert.match(drawn(false), /npm test/);
		assert.doesNotMatch(drawn(false), /What the agent reads/);
		assert.match(drawn(true), /What the agent reads/);
		assert.ok(!drawn(true).includes("\u001b[2J"));
	});
});
