import { setTimeout as delay } from "node:timers/promises";
import { scheduleHostedTerminalSweep } from "../hosted-terminal-sweep.ts";
import {
	assert,
	createTestDir,
	describe,
	herdrCoreCalls,
	it,
	useOnlyFakeHerdrCore,
} from "../../../test/support/index.ts";

// Contract: README "Background children": a top-level session in a herdr-core terminal sweeps orphaned hosted
// terminals after it starts; a child session does not.

const SWEEP_LIST = "ls --all --json --label pi-subagents.background.v1=1";

/** The fake core's calls once the deferred sweep had time to run. */
async function callsAfterSchedule(env: Record<string, string | undefined>): Promise<string[]> {
	const logFile = useOnlyFakeHerdrCore(createTestDir());

	scheduleHostedTerminalSweep(env);
	await delay(1000);

	try {
		return herdrCoreCalls(logFile);
	} catch {
		return [];
	}
}

void describe("sweep of orphaned hosted terminals at session start", () => {
	void it("runs after a top-level session in a herdr-core terminal starts", async () => {
		assert.deepEqual(await callsAfterSchedule({ HC_TERMINAL_ID: "t1" }), [SWEEP_LIST]);
	});

	for (const [name, env] of [
		["a child session", { HC_TERMINAL_ID: "t1", PI_SUBAGENT_NAME: "worker" }],
		["a session outside herdr-core", {}],
	] as const) {
		void it(`does not run in ${name}`, async () => {
			assert.deepEqual(await callsAfterSchedule(env), []);
		});
	}
});
