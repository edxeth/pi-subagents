import { mock } from "node:test";
import { scheduleHostedTerminalSweep } from "../herdr-core-cleanup.ts";
import {
	assert,
	createTestDir,
	describe,
	herdrCoreCalls,
	it,
	useOnlyFakeHerdrCore,
	waitUntil,
} from "../../../test/support/index.ts";

const SWEEP_LIST = "ls --all --json --label pi-subagents.background.v1=1";

const WAIT_MS = 5000;

function readCalls(logFile: string) {
	try {
		return herdrCoreCalls(logFile);
	} catch {
		return [];
	}
}

void describe("sweep of orphaned hosted terminals at session start", () => {
	void it("runs after a top-level session in a herdr-core terminal starts", async () => {
		const logFile = useOnlyFakeHerdrCore(createTestDir());

		scheduleHostedTerminalSweep({ HC_TERMINAL_ID: "t1" });
		await waitUntil(() => readCalls(logFile).includes(SWEEP_LIST), "the sweep's herdr-core listing", WAIT_MS);
		assert.deepEqual(readCalls(logFile), [SWEEP_LIST]);
	});

	for (const [name, env, runs] of [
		["a top-level session in a herdr-core terminal", { HC_TERMINAL_ID: "t1" }, 1],
		["a child session", { HC_TERMINAL_ID: "t1", PI_SUBAGENT_NAME: "worker" }, 0],
		["a session outside herdr-core", {}, 0],
	] as const) {
		void it(`schedules the sweep ${runs} time(s) in ${name}`, (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const sweep = mock.fn(async () => {});

			scheduleHostedTerminalSweep(env, sweep);
			assert.equal(sweep.mock.callCount(), 0, "the sweep waits for the session start to finish");
			t.mock.timers.runAll();
			assert.equal(sweep.mock.callCount(), runs);
		});
	}
});
