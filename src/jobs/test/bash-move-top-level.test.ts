import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { findJob } from "../background-jobs.ts";
import { moveForegroundCall } from "../../child-state/foreground-bash-calls.ts";
import { assert, waitUntil } from "../../../test/support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const WAIT_MS = 10_000;

void describe("a top-level bash call moved to the background (ADR 0011)", () => {
	void it("returns the approved text as a plain result, and the command goes on as a job whose exit message arrives later", async (t) => {
		const h = await movableBashSession(t, (_request, index) =>
			index === 0 ? [bashCall("call-1", waitingCommand("go", 3))] : done(),
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);
		await h.output(call.callId, "started");

		const moved = await moveForegroundCall({
			callId: call.callId,
			runId: call.runId,
			invocation: call.invocation,
			actor: { by: "parent", parent: "root" },
			note: "this build hangs on the lock file, look at the log",
		});

		assert.ok(moved.moved, JSON.stringify(moved));
		await prompting;

		const result = h.results().find((seen) => seen.id === "call-1");

		assert.ok(result, "the model saw the call's result");
		assert.equal(result.isError, false, "a top-level call returns its text as a normal result");
		const recorded = h.session.messages.find((message) => message.role === "toolResult");

		assert.ok(recorded?.role === "toolResult");
		assert.equal(
			JSON.stringify(recorded).includes("exit_code"),
			false,
			"no structured value: no exit status exists yet",
		);
		assert.equal(h.structuredResult("call-1"), undefined, "the call's own result carries no structured value");
		const lines = result.text.split("\n");

		assert.match(lines[0] ?? "", /^bash: your parent \(root\) moved this command to the background after \d+s\.$/);
		assert.equal(
			lines[1],
			`It still runs as job ${moved.jobId} and has not finished. Do not rely on its result and do not start it again.`,
		);
		assert.equal(lines[2], "Its exit status and the end of its log arrive later as a message by themselves.");
		assert.match(lines[3] ?? "", /^It ends by itself or with this session; you have no tool to stop it\.$/);
		assert.ok(lines[4]?.startsWith(`Log: ${moved.logPath}`), lines[4]);
		assert.equal(lines[5], `Your parent's note: "this build hangs on the lock file, look at the log"`);
		assert.equal(lines[6], "Last 20 lines of the log so far:");
		assert.equal(lines[7], "  started");

		const job = findJob(moved.jobId);

		assert.equal(job?.state, "running", "the command still runs after the call returned");
		assert.equal(job?.startedAt, call.startedAt, "the job keeps the call's own start time");
		h.release("go");
		await waitUntil(() => job?.state === "exited", "the job's end", WAIT_MS);
		assert.equal(job?.exitCode, 3);
		assert.match(readFileSync(moved.logPath, "utf8"), /started\nfinished/);
		await waitUntil(() => h.customMessages("background_command_exit").length > 0, "the exit message", WAIT_MS);
		assert.match(h.customMessages("background_command_exit")[0] ?? "", /exited 3 after/);
		h.assertOffline();
	});
});
