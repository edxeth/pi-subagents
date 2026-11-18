import { describe, it } from "node:test";
import {
	PARENT_FINAL,
	PARENT_INTERIM,
	PARENT_TURN_END,
	type StreamPastReport,
} from "../../../test/support/background-parent-process.ts";
import {
	assistantEntry,
	exitOf,
	isLive,
	RUN_MS,
	SIGTERM_EXIT_CODE,
	start,
	waitUntil,
	watchAsCaller,
	WATCHED_HOLD_MS,
} from "../../../test/support/durable-turn-parent.ts";
import { assert } from "../../../test/support/index.ts";
import { hasRunOpenMarker } from "../run-open-marker.ts";
import { createLetterId, inboxPathForSession, writeLetter } from "../inbox.ts";

const STREAM_PAST_REPORT: { label: string; streamPastReport: StreamPastReport }[] = [
	{ label: "the launch shares its batch with another tool call", streamPastReport: "mixed-batch" },
	{ label: "the launch alone, PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1", streamPastReport: "opt-out" },
];

// A watched `pi -p` parent under its caller's real watcher: see test/support/durable-turn-parent.ts.
void describe("a real pi -p parent under its caller's watcher (ticket 15, issue 17)", () => {
	void it("is not reaped by its caller's watcher while it holds for its own child (a nested background parent)", async (t) => {
		const run = start(t, "stall", true, undefined, true);
		const sessionFile = run.sessionFile;
		assert.ok(sessionFile, "the watched parent has a session file");
		await waitUntil(() => run.childRequests().length > 0, RUN_MS, "the child's model request");
		await waitUntil(() => run.childSessionFile() !== undefined, RUN_MS, "the child's session file");
		const childSession = run.childSessionFile();
		assert.ok(childSession);

		// A note from the child: the parent's model answers it with text and the run holds again. That text is the
		// last assistant text of a session the watcher reads, which a finished child also leaves.
		writeLetter(inboxPathForSession(sessionFile), {
			id: createLetterId(),
			kind: "note",
			body: "Still mapping; wait for my report.",
			replyTo: undefined,
			sentAt: Date.now(),
			from: { inbox: inboxPathForSession(childSession), name: "import-scout", agent: "scout", cwd: process.cwd() },
		});
		await waitUntil(
			() => run.parentEntries().some((entry) => entry.role === "assistant" && entry.text.includes(PARENT_TURN_END)),
			RUN_MS,
			"the parent's answer to the note",
		);

		const { signals, watching } = watchAsCaller(run);

		await new Promise((resolve) => setTimeout(resolve, WATCHED_HOLD_MS));
		assert.deepEqual(signals, [], "the watcher did not stop the holding parent");
		assert.equal(hasRunOpenMarker(sessionFile), true, "the held run is marked open");
		const childPid = run.childPid();
		assert.ok(childPid !== undefined && isLive(childPid), "the parent's child still runs");

		run.process.kill("SIGTERM");
		await watching;
		assert.equal((await exitOf(run)).code, SIGTERM_EXIT_CODE, run.stderr());
		assert.equal(hasRunOpenMarker(sessionFile), false, "the shutdown cleared the marker");
	});

	for (const { label, streamPastReport } of STREAM_PAST_REPORT) {
		void it(`is not reaped by its caller's watcher while it answers a report that came in as it ended a turn (${label})`, async (t) => {
			// Issue 17: the parent's model goes on after an async launch, and the child reports while the parent streams
			// the text that ends its turn. Pi queues the report as a steer and starts another turn with it inside the same
			// run, with no agent_end in between, so no durable hold ever marks the run. While that turn runs, the interim
			// text is the last assistant text of the session, which a finished child also leaves.
			const run = start(t, "report", true, undefined, true, streamPastReport);
			const { signals, watching } = watchAsCaller(run);
			await exitOf(run);
			const result = await watching;
			const entries = run.parentEntries();
			const interim = assistantEntry(entries, PARENT_INTERIM);
			const report = entries.findIndex((entry) => entry.customType === "subagent_result");
			const final = assistantEntry(entries, PARENT_FINAL);
			const finalAt = final >= 0 ? Date.parse(entries[final].timestamp ?? "") : Number.POSITIVE_INFINITY;

			// A signal after the answer is the watcher's own job: a finished child whose process did not exit.
			assert.deepEqual(
				signals.filter(({ at }) => at < finalAt),
				[],
				"the caller's watcher stopped the parent before it answered the report",
			);
			assert.ok(
				interim >= 0 && interim < report,
				"the report came in during the turn that ended with the interim text",
			);
			assert.ok(report < final, "the parent answered the report");
			assert.ok(result.summary.includes(PARENT_FINAL), `the caller got the answer, not "${result.summary}"`);
		});
	}
});
