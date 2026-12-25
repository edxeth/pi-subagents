import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AgentToolResult, BashToolDetails } from "@earendil-works/pi-coding-agent";
import { assert as checkProperty, asyncProperty, boolean, constantFrom, shuffledSubarray } from "fast-check";
import { listJobs, stopAllJobs, subscribeJobs } from "../background-jobs.ts";
import {
	currentRunId,
	listForegroundCalls,
	type MoveOutcome,
	moveForegroundCall,
	setBashUnavailable,
} from "../../child-state/foreground-bash-calls.ts";
import { runMovableCall } from "../command/movable-bash-call.ts";
import * as moveModule from "../command/moved-bash-job.ts";
import { toolContext } from "../../../test/support/extension-context.ts";
import { assert, createTestDir } from "../../../test/support/index.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

type Result = AgentToolResult<BashToolDetails | undefined>;

type Step = "settle" | "move" | "load" | "abort";

type Listener = "none" | "throwing" | "aborting";

const REAL_RESULT: Result = {
	content: [{ type: "text", text: "real output" }],
	details: undefined,
	structuredContent: { output: "real output", truncated: false, exit_code: 0, wall_time_seconds: 1 },
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(async () => {
	await stopAllJobs();
	resetRuntimeSlots("foregroundBash");
});

function scenario(failing: boolean) {
	let settleCommand!: () => void;
	const ended = { done: false };

	const end = (how: () => void) => {
		if (ended.done) return;
		ended.done = true;
		how();
	};

	const execute = (signal: AbortSignal) =>
		new Promise<Result>((resolve, reject) => {
			signal.addEventListener("abort", () => end(() => reject(new Error("partial\n\nCommand aborted"))), {
				once: true,
			});
			settleCommand = () =>
				end(() =>
					failing ? reject(new Error("partial\n\nCommand terminated without an exit code")) : resolve(REAL_RESULT),
				);
		});

	return { execute, settle: () => settleCommand() };
}

void describe("the single owner of a bash call's command", () => {
	void it("reports each command once, never both as the call's result and as a job, whatever a job listener does", async () => {
		const dir = createTestDir();

		process.env.PI_JOB_LOG_TEMP_ROOT = join(dir, "job-logs");
		mkdirSync(process.env.PI_JOB_LOG_TEMP_ROOT, { mode: 0o700 });

		await checkProperty(
			asyncProperty(
				shuffledSubarray<Step>(["settle", "move", "load", "abort"], { minLength: 4, maxLength: 4 }),
				boolean(),
				boolean(),
				constantFrom<Listener>("none", "throwing", "aborting"),
				async (order, withAbort, failing, listener) => {
					resetRuntimeSlots("foregroundBash");
					setBashUnavailable(undefined);
					await stopAllJobs();
					const steps = withAbort ? order : order.filter((step) => step !== "abort");
					const command = scenario(failing);
					const caller = new AbortController();

					const unsubscribe = subscribeJobs(() => {
						if (listener === "throwing") throw new Error("a job listener failed");

						if (listener === "aborting") caller.abort();
					});

					const exits: string[] = [];
					let loaded!: () => void;

					const loading = new Promise<void>((resolve) => {
						loaded = resolve;
					});

					const call = runMovableCall({
						execute: (signal) => command.execute(signal),
						callId: "call-1",
						params: { command: "work" },
						signal: caller.signal,
						onUpdate: () => {},
						ctx: toolContext({ cwd: dir }),
						sink: {
							sendMessage: (message) => {
								if (message.customType === "background_command_exit") exits.push(JSON.stringify(message.content));
							},
						},
						openCalls: new Map([["call-1", { name: "bash", parentId: undefined }]]),
						execCommandActive: () => false,
						loadMove: async () => {
							await loading;

							return moveModule;
						},
					}).then(
						(result) => ({
							kind: "returned" as const,
							text: result.content.map((part) => ("text" in part ? part.text : "")).join(""),
						}),
						(error: Error) => ({ kind: "threw" as const, text: error.message }),
					);

					let move: Promise<MoveOutcome> | undefined;

					for (const step of steps) {
						if (step === "settle") command.settle();
						else if (step === "abort") caller.abort();
						else if (step === "load") loaded();
						else
							move = moveForegroundCall({
								callId: "call-1",
								runId: currentRunId(),
								invocation: listForegroundCalls().find((listed) => listed.callId === "call-1")?.invocation ?? "",
								actor: { by: "operator" },
							});
						// oxlint-disable-next-line no-await-in-loop -- each step must land before the next one starts.
						await flush();
					}

					const ended = await call;
					const outcome = await move;

					command.settle();

					for (let tick = 0; tick < 5; tick++) {
						// oxlint-disable-next-line no-await-in-loop -- each tick lets the job's settle land.
						await flush();
					}

					unsubscribe();

					const movedText = ended.text.startsWith("bash: the operator moved this command to the background");

					if (outcome?.moved) {
						assert.ok(movedText, `a committed move ends the call with the move's text: ${ended.text}`);
						assert.equal(listJobs().length, 1, "one job owns the command");
						assert.equal(exits.length, 1, "the job reports the command's end once");
						assert.notEqual(listJobs()[0]?.state, "running", "the job has settled");
						assert.notEqual(
							listJobs()[0]?.error,
							"Command aborted",
							"the caller's abort no longer reaches a moved command",
						);
					} else {
						assert.ok(!movedText, `a refused move leaves the call's own end: ${ended.text}`);
						assert.equal(listJobs().length, 0, "no job for a command the call reported");
						assert.equal(exits.length, 0, "no exit message for a command the call reported");
					}
				},
			),
			{ numRuns: 200 },
		);
	});
});
