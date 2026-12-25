import { describe, it } from "node:test";
import { findJob } from "../../src/jobs/background-jobs.ts";
import { moveForegroundCall } from "../../src/child-state/foreground-bash-calls.ts";
import installChildExecCommand from "../../src/jobs/command/child-exec-command.ts";
import { installChildJobLifecycle } from "../../src/child/child-job-lifecycle.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import { assert, usePrivateAgentDir, waitUntil } from "../support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../support/movable-bash-session.ts";

usePrivateAgentDir();

const WAIT_MS = 10_000;

const OPERATOR = { by: "operator" as const };

type Harness = Awaited<ReturnType<typeof movableBashSession>>;

async function moveTheCall(h: Harness) {
	const [call] = await h.running();

	assert.ok(call);
	await h.output(call.callId, "started");

	const moved = await moveForegroundCall({
		callId: call.callId,
		runId: call.runId,
		invocation: call.invocation,
		actor: OPERATOR,
	});

	assert.ok(moved.moved, JSON.stringify(moved));
	const job = findJob(moved.jobId);

	assert.ok(job);

	return { moved, job };
}

function withExecCommand(pi: Parameters<typeof installChildJobLifecycle>[0]) {
	installChildExecCommand(pi, installChildJobLifecycle(pi));
}

void describe("a moved command after its call returned (ADR 0011)", () => {
	void it("keeps running through Escape and the run's end, and ends by itself later", async (t) => {
		const h = await movableBashSession(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done(),
		);

		const prompting = h.session.prompt("Run it.");
		const { job } = await moveTheCall(h);

		await h.session.abort();
		await prompting;
		assert.equal(job.state, "running", "Escape no longer reaches the moved command");
		h.release("go");
		await waitUntil(() => job.state === "exited", "the job's end", WAIT_MS);
		assert.equal(job.exitCode, 0, "the command finished its own work");
	});

	void it("stops at exec_command's stop, with the stop line in the call's text", async (t) => {
		process.env.PI_SUBAGENT_EXEC_COMMAND = "1";
		t.after(() => {
			delete process.env.PI_SUBAGENT_EXEC_COMMAND;
		});

		const h = await movableBashSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("never"))] : done()),
			{ lifecycle: withExecCommand },
		);

		const prompting = h.session.prompt("Run it.");
		const { moved, job } = await moveTheCall(h);

		await prompting;
		const text = h.results().find((seen) => seen.id === "call-1")?.text ?? "";

		assert.equal(
			text.split("\n")[3],
			`To look now: exec_command({ action: "status", id: "${moved.jobId}" }). To end it: action "stop".`,
		);
		const tool = h.session.getToolDefinition(EXEC_COMMAND_TOOL_NAME);

		assert.ok(tool);
		const context = h.session.extensionRunner.createToolContext("stop-1", undefined);
		const stopping = await tool.execute("stop-1", { action: "stop", id: moved.jobId }, undefined, undefined, context);

		assert.match(JSON.stringify(stopping.content), /Stopping job .*: its bash call is aborted/);
		await waitUntil(() => job.state === "stopped", "the stopped job", WAIT_MS);
	});

	void it("ends at the call's own timeout and says so", async (t) => {
		const h = await movableBashSession(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("never"), 2)] : done(),
		);

		const prompting = h.session.prompt("Run it.");
		const { job } = await moveTheCall(h);

		await prompting;
		assert.match(h.results()[0]?.text ?? "", /It ends by itself, at its 2 s timeout, or with this session;/);
		await waitUntil(() => job.state !== "running", "the job's end", WAIT_MS);
		assert.equal(job.state, "timed-out");
		await waitUntil(() => h.customMessages("background_command_exit").length > 0, "the exit message", WAIT_MS);
		assert.match(h.customMessages("background_command_exit")[0] ?? "", /timed out at its 2s limit/);
	});

	void it("stops with the session's end and sends no exit message", async (t) => {
		const h = await movableBashSession(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("never"))] : done(),
		);

		const prompting = h.session.prompt("Run it.");
		const { job } = await moveTheCall(h);

		await prompting;
		await h.stop();
		assert.equal(job.state, "stopped");
		assert.equal(job.stoppedBySessionEnd, true);
		assert.deepEqual(h.customMessages("background_command_exit"), []);
	});
});
