import { describe, it } from "node:test";
import { findJob } from "../background-jobs.ts";
import { moveForegroundCall } from "../foreground-bash-calls.ts";
import { assert, waitUntil } from "../../../test/support/index.ts";
import { codemodeCall, done, movableBashSession, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const WAIT_MS = 10_000;

function script(body: string) {
	return codemodeCall("call-1", body);
}

async function moveNested(caught: boolean, t: Parameters<typeof movableBashSession>[0]) {
	const command = JSON.stringify(waitingCommand("go"));

	const code = caught
		? `try { await tools.bash({ command: ${command} }); return "finished"; } catch (error) { text("caught: " + error.message.split("\\n")[0]); await tools.bash({ command: "echo next step" }); return "went on"; }`
		: `await tools.bash({ command: ${command} }); return "finished";`;

	const h = await movableBashSession(t, (_request, index) => (index === 0 ? [script(code)] : done()));
	const prompting = h.session.prompt("Run the script.");
	const [call] = await h.running();

	assert.ok(call);
	assert.equal(call.parentId, "call-1", "Pi's parentToolCallId marks the call as nested");
	await h.output(call.callId, "started");

	const moved = await moveForegroundCall({
		callId: call.callId,
		runId: call.runId,
		actor: { by: "operator" },
		note: undefined,
	});

	assert.ok(moved.moved, JSON.stringify(moved));
	assert.equal(moved.nested, true);
	await prompting;

	return { h, moved, result: h.results().find((seen) => seen.id === "call-1") };
}

void describe("a bash call nested in a codemode script, moved to the background (ADR 0011)", () => {
	void it("fails the nested call with the approved text, so an uncaught script ends with it as its error", async (t) => {
		const { h, moved, result } = await moveNested(false, t);

		assert.ok(result);
		assert.equal(result.isError, true, "the script did not run on as if the command had finished");
		assert.match(result.text, /bash: the operator moved this command to the background after \d+s\./);
		assert.ok(result.text.includes(`It still runs as job ${moved.jobId} and has not finished.`), result.text);
		assert.ok(!result.text.includes("Operator's note"), "no note, no note line");
		assert.equal(findJob(moved.jobId)?.state, "running");
		h.release("go");
		await waitUntil(() => findJob(moved.jobId)?.state === "exited", "the job's end", WAIT_MS);
	});

	void it("lets a script that catches the error go on with its next step, and the command still runs as the job", async (t) => {
		const { h, moved, result } = await moveNested(true, t);

		assert.ok(result);
		assert.equal(result.isError, false);
		assert.match(result.text, /caught: bash: the operator moved this command to the background/);
		assert.match(result.text, /went on/);
		assert.equal(findJob(moved.jobId)?.state, "running", "the caught error did not stop the command");
		h.release("go");
		await waitUntil(() => findJob(moved.jobId)?.state === "exited", "the job's end", WAIT_MS);
		assert.equal(findJob(moved.jobId)?.exitCode, 0);
	});
});
