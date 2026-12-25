import { getShellReadyDelayMs } from "../shell-ready-delay.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";

void describe("getShellReadyDelayMs", () => {
	void it("uses a configurable shell-ready delay", () => {
		delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
		assert.equal(getShellReadyDelayMs(), 500);

		process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "2500";
		assert.equal(getShellReadyDelayMs(), 2500);

		process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "nope";
		assert.equal(getShellReadyDelayMs(), 500);
	});
});
