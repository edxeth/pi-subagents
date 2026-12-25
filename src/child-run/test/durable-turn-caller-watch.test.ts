import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	PARENT_FINAL,
	PARENT_INTERIM,
	PARENT_TURN_END,
	type ParentRun,
	type StreamPastReport,
} from "../../../test/support/background-parent-process.ts";
import {
	assistantEntry,
	isLive,
	SIGTERM_EXIT_CODE,
	start,
	watchAsCaller,
	WATCHED_POLLS,
} from "../../../test/support/durable-turn-parent.ts";
import { assert } from "../../../test/support/index.ts";
import { hasRunOpenMarker } from "../run-open-marker.ts";
import { createLetterId, inboxPathForSession, writeLetter } from "../../messaging/inbox.ts";

const STREAM_PAST_REPORT: { label: string; streamPastReport: StreamPastReport }[] = [
	{ label: "the launch shares its batch with another tool call", streamPastReport: "mixed-batch" },
	{ label: "the launch alone, PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1", streamPastReport: "opt-out" },
];

async function untilWhileParentRuns(run: ParentRun, done: () => boolean, what: string) {
	while (!done()) {
		const { exitCode, signalCode } = run.process;
		assert.equal(exitCode ?? signalCode, null, `the parent ended before ${what}; stderr: ${run.stderr()}`);
		// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
		await delay(50);
	}
}

void describe("a real pi -p parent under its caller's watcher (ticket 15, issue 17)", () => {
	void it("is not reaped by its caller's watcher while it holds for its own child (a nested background parent)", async (t) => {
		const run = start(t, "stall", true, undefined, true);
		const sessionFile = run.sessionFile;
		assert.ok(sessionFile, "the watched parent has a session file");
		await untilWhileParentRuns(run, () => run.childRequests().length > 0, "the child's model request");
		await untilWhileParentRuns(run, () => run.childSessionFile() !== undefined, "the child's session file");
		const childSession = run.childSessionFile();
		assert.ok(childSession);

		writeLetter(inboxPathForSession(sessionFile), {
			id: createLetterId(),
			kind: "note",
			body: "Still mapping; wait for my report.",
			replyTo: undefined,
			sentAt: Date.now(),
			from: { inbox: inboxPathForSession(childSession), name: "import-scout", agent: "scout", cwd: process.cwd() },
		});
		await untilWhileParentRuns(
			run,
			() => run.parentEntries().some((entry) => entry.role === "assistant" && entry.text.includes(PARENT_TURN_END)),
			"its answer to the note",
		);

		const { signals, watching, polls } = watchAsCaller(run);

		await untilWhileParentRuns(
			run,
			() => polls() >= WATCHED_POLLS || signals.length > 0,
			"its caller's watcher polled it while it held",
		);
		assert.deepEqual(signals, [], "the watcher did not stop the holding parent");
		assert.equal(hasRunOpenMarker(sessionFile), true, "the held run is marked open");
		const childPid = run.childPid();
		assert.ok(childPid !== undefined && isLive(childPid), "the parent's child still runs");

		run.process.kill("SIGTERM");
		await watching;
		assert.equal((await run.exited).code, SIGTERM_EXIT_CODE, run.stderr());
		assert.equal(hasRunOpenMarker(sessionFile), false, "the shutdown cleared the marker");
	});

	for (const { label, streamPastReport } of STREAM_PAST_REPORT) {
		void it(`is not reaped by its caller's watcher while it answers a report that came in as it ended a turn (${label})`, async (t) => {
			const run = start(t, "report", true, undefined, true, streamPastReport);
			const { signals, watching } = watchAsCaller(run);
			await run.exited;
			const result = await watching;
			const entries = run.parentEntries();
			const interim = assistantEntry(entries, PARENT_INTERIM);
			const report = entries.findIndex((entry) => entry.customType === "subagent_result");
			const final = assistantEntry(entries, PARENT_FINAL);
			const finalAt = final >= 0 ? Date.parse(entries[final].timestamp ?? "") : Number.POSITIVE_INFINITY;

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
