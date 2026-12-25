import { join } from "node:path";
import { describe, it } from "node:test";
import { findJob } from "../../src/jobs/background-jobs.ts";
import { installChildStateRecorder } from "../../src/child-state/child-state-recorder.ts";
import { RECORDED_SESSION_WORK } from "../../src/jobs/recorded-session-work.ts";
import { readChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { moveForegroundRow } from "../../src/jobs/overlay/foreground-move-route.ts";
import { ownJobs } from "../../src/jobs/overlay/jobs-source.ts";
import { canStop, jobKey } from "../../src/jobs/overlay/jobs-tree.ts";
import { assert, createTestDir, waitUntil, writeFileSync } from "../support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../support/movable-bash-session.ts";

const WAIT_MS = 10_000;

void describe("the /jobs overlay's move of this session's running bash call (plan section 4)", () => {
	void it("lists the running call from the wrapper's registry, marks it movable in the state file, and turns the row into a stoppable job on a move, steering a long note whole (review F6)", async (t) => {
		const stateSession = join(createTestDir(), "child.jsonl");

		writeFileSync(stateSession, "");

		const h = await movableBashSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			{
				extra: [(pi) => installChildStateRecorder(pi, RECORDED_SESSION_WORK, { PI_SUBAGENT_SESSION: stateSession })],
			},
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);
		await h.output(call.callId, "started");
		const row = ownJobs().find((listed) => listed.foreground?.callId === "call-1");

		assert.ok(row, "the foreground row");
		assert.match(row.command, /echo started/);
		await waitUntil(
			() => {
				const read = readChildStateSidecar(stateSession);

				return (
					read.kind === "ok" &&
					read.state.runningTools.some((tool) => tool.id === "call-1" && tool.movable === row.foreground?.invocation)
				);
			},
			"the movable marker in the state file",
			WAIT_MS,
		);

		const note = `${"n".repeat(600)} look at the lock`;
		const steered: unknown[] = [];
		const sink = { sendMessage: (message: { content: unknown }) => void steered.push(message.content) };
		const result = await moveForegroundRow(row, note, { letters: undefined, sink });

		assert.equal(result.kind, "sent", result.text);
		assert.ok(result.jobId);
		await prompting;
		const listed = ownJobs();

		assert.equal(
			listed.some((entry) => entry.foreground !== undefined),
			false,
			"the row left the list",
		);
		const moved = listed.find((entry) => entry.id === result.jobId);

		assert.ok(moved, "the job took its place");
		assert.equal(jobKey(moved), `own/${result.jobId}`);
		assert.equal(canStop(moved), true, "k stops it as any job");
		const callText = h.results().find((seen) => seen.id === "call-1")?.text ?? "";

		assert.ok(callText.includes("the operator moved this command"), callText);
		assert.ok(callText.includes("the whole note follows as a message"), callText);
		assert.equal(steered.length, 1);
		assert.ok(String(steered[0]).endsWith(note), String(steered[0]));

		const again = await moveForegroundRow(row, "", { letters: undefined });

		assert.deepEqual(
			again,
			{ kind: "error", text: "Not moved: that bash call is no longer running" },
			"the stale row moves nothing",
		);
		h.release("go");
		await waitUntil(() => findJob(result.jobId ?? "")?.state === "exited", "the job's own end", WAIT_MS);
		h.assertOffline();
	});
});
