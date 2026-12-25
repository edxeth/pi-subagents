import { useOnlyFakeHerdrCore } from "../../../../test/support/herdr-core-fake.ts";
import { assert, createTestDir, describe, herdrCoreCalls, it, join } from "../../../../test/support/index.ts";
import { type FailedPaneStart, paneStartError, startChildInPane } from "../pane-start.ts";

async function failToSend(dir: string) {
	process.env.FAKE_HC_SEND_EXIT = "9";

	const outcome = await startChildInPane({
		title: "worker",
		placement: {},
		shellInput: () => ({
			piArgs: ["--session", "x"],
			envOverrides: {},
			doneSentinelFile: join(dir, "x.done"),
		}),
	});

	assert.ok(outcome.kind === "failed");

	return outcome satisfies FailedPaneStart;
}

void describe("a pane start whose launch command could not be sent", () => {
	void it("closes the new surface and reports the send error", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);

		const failed = await failToSend(dir);

		assert.match(paneStartError(failed, "new surface").message, /^herdr-core send t7 failed: send refused$/);
		assert.deepEqual(herdrCoreCalls(logFile).slice(-2), ["kill t7", "rm t7"]);
	});

	void it("adds a failed close of the new surface to the send error", async () => {
		const dir = createTestDir();
		useOnlyFakeHerdrCore(dir);
		process.env.FAKE_HC_KILL_EXIT = "1";
		process.env.FAKE_HC_KILL_KIND = "internal";

		const failed = await failToSend(dir);

		assert.match(
			paneStartError(failed, "new surface").message,
			/herdr-core send t7 failed: send refused; closing the new surface t7 also failed: herdr-core kill t7 failed: kill refused/,
		);
	});
});
