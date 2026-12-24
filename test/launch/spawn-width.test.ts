import { routeSubagentOutcome } from "../../src/child-run/result-router.ts";
import {
	MAX_SPAWN_WIDTH,
	claimSpawnWidthSlot,
	getSpawnWidthLimit,
	getLiveSlotCount,
	initializeSpawnWidthForSession,
	releaseSlots,
	spawnWidthRefusal,
	tryAcquireSlots,
} from "../../src/launch/spawn-width.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/launch/tool/subagent-tools.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/resume/resume-service.ts";
import { afterEach, assert, createTestDir, describe, it, join, writeFileSync } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { textOf } from "../support/report-details.ts";

isolateAmbientSpawnGrant();

function makeRunning(id: string) {
	const runningSubagent: RunningSubagent = {
		id,
		name: id,
		task: "Task",
		title: "Task",
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: `/tmp/${id}.jsonl`,
	};

	return runningSubagent;
}

function makeResult() {
	const subagentResult: SubagentResult = {
		name: "worker",
		task: "Task",
		summary: "Done",
		summarySource: "subagent",
		exitCode: 0,
		elapsed: 1,
	};

	return subagentResult;
}

function registerToolWithRuntime(runtimeOverrides: Partial<SubagentToolRuntime> = {}) {
	const recorder = new ExtensionRecorder();

	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({ spawning: true }),
		resolveEffectiveSessionMode: () => "lineage-only",
		resolveTaskSessionMode: () => "lineage-only",
		launchBackgroundSubagent: async (params) => makeRunning(params.name),
		launchSubagent: async (params) => makeRunning(params.name),
		watchBackgroundSubagent: async () => new Promise<SubagentResult>(() => {}),
		watchSubagent: async () => new Promise<SubagentResult>(() => {}),
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
		stopRunningSubagent: async () => {},
		...runtimeOverrides,
	};

	registerSubagentCoreTools(recorder, () => true, runtime);

	const tool = recorder.tools.get("subagent");

	if (!tool) throw new Error("subagent tool was not registered");

	return tool;
}

const child = (name: string) => ({
	name,
	task: `Task for ${name}`,
	title: `Title for ${name}`,
	agent: "worker-a",
});

void describe("spawn width semaphore", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("counts acquired slots and releases them without going below zero", () => {
		assert.equal(tryAcquireSlots(2, 3), true);
		assert.equal(getLiveSlotCount(), 2);
		assert.equal(tryAcquireSlots(2, 3), false);
		releaseSlots(1);
		assert.equal(getLiveSlotCount(), 1);
		assert.equal(tryAcquireSlots(2, 3), true);
		assert.equal(getLiveSlotCount(), 3);
		releaseSlots(99);
		assert.equal(getLiveSlotCount(), 0);
	});

	void it("applies the width backstop to configured and unlimited sessions", () => {
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "99";
		initializeSpawnWidthForSession();
		assert.equal(getSpawnWidthLimit(), MAX_SPAWN_WIDTH);

		delete process.env.PI_SUBAGENT_SPAWN_WIDTH;
		initializeSpawnWidthForSession();
		assert.equal(getSpawnWidthLimit(), MAX_SPAWN_WIDTH);
		assert.equal(tryAcquireSlots(MAX_SPAWN_WIDTH, getSpawnWidthLimit()), true);
		assert.equal(tryAcquireSlots(1, getSpawnWidthLimit()), false);
	});

	void it("returns a recoverable refusal with a kill remedy at the live limit", async () => {
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "1";
		initializeSpawnWidthForSession();
		assert.equal(tryAcquireSlots(1, getSpawnWidthLimit()), true);
		let launches = 0;

		const tool = registerToolWithRuntime({
			launchBackgroundSubagent: async (params) => {
				launches++;

				return makeRunning(params.name);
			},
		});

		const result = await tool.execute(
			"call-1",
			child("worker-a"),
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		assert.equal(
			textOf(result),
			"Error: this launch needs 1 subagent slot, but only 0 of 1 are free. Wait for a running subagent to report; subagent_kill frees a slot at once. Interactive children with auto-exit: false keep their slot until the pane closes.",
		);
		assert.equal(launches, 0);
	});

	void it("rejects an oversized batch before launching or acquiring slots", async () => {
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "2";
		initializeSpawnWidthForSession();
		let launches = 0;

		const tool = registerToolWithRuntime({
			launchBackgroundSubagent: async (params) => {
				launches++;

				return makeRunning(params.name);
			},
		});

		const result = await tool.execute(
			"call-2",
			{ children: [child("worker-a"), child("worker-b"), child("worker-c")] },
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		assert.equal(
			textOf(result),
			"Error: this launch needs 3 subagent slots, but the limit is 2. Launch fewer children in one call.",
		);
		assert.equal(launches, 0);
		assert.equal(getLiveSlotCount(), 0);
	});

	void it("names the operator variable only when it is what sets the limit", () => {
		initializeSpawnWidthForSession({ PI_SUBAGENT_MAX_SPAWN_WIDTH: "2" });
		assert.equal(
			spawnWidthRefusal(3, 2),
			"Error: this launch needs 3 subagent slots, but the limit is 2. Launch fewer children in one call. The operator can raise the limit with PI_SUBAGENT_MAX_SPAWN_WIDTH.",
		);

		initializeSpawnWidthForSession({ PI_SUBAGENT_MAX_SPAWN_WIDTH: "256" });
		assert.equal(
			spawnWidthRefusal(300, 256),
			"Error: this launch needs 300 subagent slots, but the limit is 256. Launch fewer children in one call.",
		);
	});

	void it("rolls back reservations for children that were not launched", async () => {
		process.env.PI_SUBAGENT_SPAWN_WIDTH = "3";
		initializeSpawnWidthForSession();
		let launches = 0;

		const tool = registerToolWithRuntime({
			launchBackgroundSubagent: async (params) => {
				launches++;

				if (launches === 2) throw new Error("launch failed");

				return makeRunning(params.name);
			},
		});

		await assert.rejects(
			tool.execute(
				"call-3",
				{ children: [child("worker-a"), child("worker-b"), child("worker-c")] },
				undefined,
				undefined,
				toolContext({ hasUI: false, cwd: process.cwd() }),
			),
			/launch failed/,
		);
		assert.equal(launches, 2);
		assert.equal(getLiveSlotCount(), 1);
	});

	void it("releases a claimed slot through the completion routing path", () => {
		assert.equal(tryAcquireSlots(1, 1), true);
		const running = makeRunning("completed-child");
		claimSpawnWidthSlot(running);
		setRunningSubagentForTest(running);
		routeSubagentOutcome({
			pi: { sendMessage() {} },
			running,
			result: makeResult(),
			formatElapsed: (elapsed) => `${elapsed}s`,
			updateWidget: () => {},
		});
		assert.equal(getLiveSlotCount(), 0);
	});
});

function emptyResumeRuntime() {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	const runtime: ResumeServiceRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
	};

	return runtime;
}

function headerOnlySession() {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(
		sessionFile,
		JSON.stringify({ type: "session", version: 3, id: "s", timestamp: new Date().toISOString(), cwd: dir }) + "\n",
	);

	return sessionFile;
}

function countingTool(agentDefs: AgentDefaults = { spawning: true }) {
	const counter = { launches: 0 };

	const tool = registerToolWithRuntime({
		loadAgentDefaults: () => agentDefs,
		launchBackgroundSubagent: async (params) => {
			counter.launches++;

			return makeRunning(params.name);
		},
	});

	return { tool, counter };
}

function children(count: number) {
	return { children: Array.from({ length: count }, (_, index) => child(`worker-${index}`)) };
}

const FULL_TAIL =
	"subagent_kill frees a slot at once. Interactive children with auto-exit: false keep their slot until the pane closes.";

void describe("operator spawn width ceiling", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("raises the top-level limit to the operator ceiling", async () => {
		process.env.PI_SUBAGENT_MAX_SPAWN_WIDTH = "40";
		initializeSpawnWidthForSession();
		assert.equal(getSpawnWidthLimit(), 40);

		const { tool, counter } = countingTool();
		await tool.execute(
			"call-raise",
			children(20),
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);
		assert.equal(counter.launches, 20);
		assert.equal(getLiveSlotCount(), 20);
	});

	void it("lets PI_SUBAGENT_SPAWN_WIDTH lower but never raise the top-level limit", () => {
		const cases: Array<{ env: Record<string, string>; limit: number }> = [
			{ env: { PI_SUBAGENT_SPAWN_WIDTH: "5", PI_SUBAGENT_MAX_SPAWN_WIDTH: "40" }, limit: 5 },
			{ env: { PI_SUBAGENT_SPAWN_WIDTH: "99", PI_SUBAGENT_MAX_SPAWN_WIDTH: "40" }, limit: 40 },
			{ env: { PI_SUBAGENT_SPAWN_WIDTH: "99" }, limit: 16 },
			{ env: { PI_SUBAGENT_MAX_SPAWN_WIDTH: "256" }, limit: 256 },
			{ env: { PI_SUBAGENT_MAX_SPAWN_WIDTH: "1" }, limit: 1 },
		];

		for (const testCase of cases) {
			initializeSpawnWidthForSession(testCase.env);
			assert.equal(getSpawnWidthLimit(), testCase.limit, JSON.stringify(testCase.env));
		}
	});

	void it("keeps a child session at 16 whatever the operator variable says", () => {
		const cases: Array<Record<string, string>> = [
			{ PI_SUBAGENT_AGENT: "lead", PI_SUBAGENT_MAX_SPAWN_WIDTH: "64" },
			{ PI_SUBAGENT_AGENT: "lead", PI_SUBAGENT_MAX_SPAWN_WIDTH: "64", PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "64" },
			{ PI_SUBAGENT_AGENT: "lead", PI_SUBAGENT_MAX_SPAWN_WIDTH: "64", PI_SUBAGENT_SPAWN_WIDTH: "64" },
			{ PI_SUBAGENT_AGENT: "lead", PI_SUBAGENT_MAX_SPAWN_WIDTH: "not-a-number" },
		];

		for (const env of cases) {
			initializeSpawnWidthForSession(env);
			assert.equal(getSpawnWidthLimit(), 16, JSON.stringify(env));
		}

		initializeSpawnWidthForSession({ PI_SUBAGENT_AGENT: "lead", PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "3" });
		assert.equal(getSpawnWidthLimit(), 3);
	});

	void it("fails launches and resumes on an invalid operator ceiling", async () => {
		const sessionFile = headerOnlySession();

		for (const bad of ["abc", "0", "-3", "257", "", " ", "1.5", "16x"]) {
			initializeSpawnWidthForSession({ PI_SUBAGENT_MAX_SPAWN_WIDTH: bad });

			const expected = (error: Error) =>
				error.message.includes("PI_SUBAGENT_MAX_SPAWN_WIDTH") &&
				error.message.includes(JSON.stringify(bad)) &&
				error.message.includes("1 to 256");

			const { tool, counter } = countingTool();

			// oxlint-disable-next-line no-await-in-loop -- each value is one session configuration, set process-wide in turn.
			await assert.rejects(
				tool.execute(
					"call-bad",
					child("worker-a"),
					undefined,
					undefined,
					toolContext({ hasUI: false, cwd: process.cwd() }),
				),
				expected,
				`launch with ${JSON.stringify(bad)}`,
			);
			// oxlint-disable-next-line no-await-in-loop -- each value is one session configuration, set process-wide in turn.
			await assert.rejects(
				resumeSubagentSession({ hasUI: false, trustedProjectCwd: null, sessionFile }, emptyResumeRuntime()),
				expected,
				`resume with ${JSON.stringify(bad)}`,
			);
			assert.equal(counter.launches, 0);
			assert.equal(getLiveSlotCount(), 0);
		}
	});

	void it("compares weighted slots in the batch pre-check, so six 3-candidate verifier children never fit 16", async () => {
		initializeSpawnWidthForSession({});
		const { tool, counter } = countingTool({ spawning: true, llmAsVerifier: true, llmAsVerifierCandidates: 3 });

		const result = await tool.execute(
			"call-weighted",
			children(6),
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		assert.equal(
			textOf(result),
			"Error: this launch needs 18 subagent slots, but the limit is 16. Launch fewer children in one call. The operator can raise the limit with PI_SUBAGENT_MAX_SPAWN_WIDTH.",
		);
		assert.deepEqual(result.details, { error: "spawn_width" });
		assert.equal(counter.launches, 0);
		assert.equal(getLiveSlotCount(), 0);
	});

	void it("leaves the operator hint out of a child session's never-fits refusal", async () => {
		process.env.PI_SUBAGENT_AGENT = "lead";
		process.env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE = "2";
		initializeSpawnWidthForSession();
		const { tool, counter } = countingTool();

		const result = await tool.execute(
			"call-child",
			children(3),
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		assert.equal(
			textOf(result),
			"Error: this launch needs 3 subagent slots, but the limit is 2. Launch fewer children in one call.",
		);
		assert.equal(counter.launches, 0);
	});

	void it("names the free slots when a launch does not fit now", async () => {
		initializeSpawnWidthForSession({ PI_SUBAGENT_SPAWN_WIDTH: "4" });
		assert.equal(tryAcquireSlots(3, getSpawnWidthLimit()), true);
		const { tool, counter } = countingTool();

		const result = await tool.execute(
			"call-full",
			children(2),
			undefined,
			undefined,
			toolContext({ hasUI: false, cwd: process.cwd() }),
		);

		assert.equal(
			textOf(result),
			`Error: this launch needs 2 subagent slots, but only 1 of 4 is free. Launch at most 1 now, or wait for a running subagent to report; ${FULL_TAIL}`,
		);
		assert.deepEqual(result.details, { error: "spawn_width" });
		assert.equal(counter.launches, 0);
		assert.equal(getLiveSlotCount(), 3);
	});

	void it("refuses a resume with the full-for-now text", async () => {
		initializeSpawnWidthForSession({ PI_SUBAGENT_SPAWN_WIDTH: "1" });
		assert.equal(tryAcquireSlots(1, getSpawnWidthLimit()), true);

		await assert.rejects(
			resumeSubagentSession(
				{ hasUI: false, trustedProjectCwd: null, sessionFile: headerOnlySession() },
				emptyResumeRuntime(),
			),
			{
				message: `Error: this launch needs 1 subagent slot, but only 0 of 1 are free. Wait for a running subagent to report; ${FULL_TAIL}`,
			},
		);
		assert.equal(getLiveSlotCount(), 1);
	});
});
