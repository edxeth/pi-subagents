import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentToolResult, BashToolDetails } from "@earendil-works/pi-coding-agent";
import { listJobs, stopAllJobs } from "../background-jobs.ts";
import {
	currentRunId,
	listForegroundCalls,
	moveForegroundCall,
	setBashUnavailable,
} from "../../child-state/foreground-bash-calls.ts";
import { runMovableCall } from "../command/movable-bash-call.ts";
import { toolContext } from "../../../test/support/extension-context.ts";
import { assert, createTestDir } from "../../../test/support/index.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

type Result = AgentToolResult<BashToolDetails | undefined>;

const OWN_RESULT: Result = { content: [{ type: "text", text: "own output" }], details: undefined };

afterEach(async () => {
	await stopAllJobs();
	resetRuntimeSlots("foregroundBash");
});

beforeEach(() => setBashUnavailable(undefined));

function heldCommand() {
	let finish!: () => void;

	const running = new Promise<Result>((resolve) => {
		finish = () => resolve(OWN_RESULT);
	});

	return { execute: () => running, finish: () => finish() };
}

void describe("a session where the move code cannot load (README: moving a child's command)", () => {
	void it("refuses the move with the load failure and keeps the command in the foreground", async () => {
		const command = heldCommand();

		const deps: Parameters<typeof runMovableCall>[0] = {
			execute: () => command.execute(),
			callId: "call-1",
			params: { command: "work" },
			signal: new AbortController().signal,
			onUpdate: () => {},
			ctx: toolContext({ cwd: createTestDir() }),
			sink: { sendMessage: () => {} },
			openCalls: new Map([["call-1", { name: "bash", parentId: undefined }]]),
			execCommandActive: () => false,
			loadMove: () => Promise.reject(new Error("Cannot find package 'typebox'")),
		};

		const call = runMovableCall(deps);

		const outcome = await moveForegroundCall({
			callId: "call-1",
			runId: currentRunId(),
			invocation: listForegroundCalls().find((listed) => listed.callId === "call-1")?.invocation ?? "",
			actor: { by: "operator" },
		});

		assert.deepEqual(outcome, {
			moved: false,
			reason: "the move code could not be loaded: Cannot find package 'typebox'",
		});
		assert.deepEqual(listJobs(), []);
		command.finish();
		assert.deepEqual(await call, OWN_RESULT, "the call returns its own result");
	});
});
