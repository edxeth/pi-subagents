import { describe, it, type TestContext } from "node:test";
import {
	CHILD_QUESTION,
	CHILD_REPORT,
	type ChildScript,
	PARENT_ANSWER,
	PARENT_TURN_END,
	type ParentRun,
	type SessionEntry,
	startBackgroundParent,
} from "../support/background-parent-process.ts";
import { assert } from "../support/index.ts";

/**
 * The durable turn in a real `pi -p` parent process (ticket 15; ADR 0006,
 * "Delivery by receiver state", "Questions" and "Terminal outcome
 * precedence"). The parent is Pi's own CLI in print mode with this checkout's
 * extension and a scripted offline model; its child `scout` is a real
 * `pi -p` child process (`test/support/background-parent-process.ts`). Each
 * case runs with the durable turn and without it
 * (`PI_SUBAGENT_DISABLE_DURABLE_TURN=1`, the sync wait of a print-mode
 * parent before ticket 15):
 *
 * - with it, the launch returns at once, the child's report reaches the
 *   parent as a steer during the held run, and the parent exits once no
 *   child is left;
 * - without it, the launch waits in its tool call and the tool result holds
 *   the child's outcome.
 *
 * Both ways the parent process ends by itself, a SIGTERM ends it at once and
 * its close policy (`terminate`, the default) stops the child, and a child's
 * time limit reaches the parent as the time-limit result.
 */

/** Pi's print mode exits with 128 + 15 after SIGTERM. */
const SIGTERM_EXIT_CODE = 143;

/** A whole parent run: two Pi CLI startups (parent and child) and the child's work, generous for a loaded machine. */
const RUN_MS = 60_000;

/** How soon the parent must exit once its last result is in its session, or after SIGTERM: a print-mode dispose, plus slack. */
const PROMPT_EXIT_MS = 5_000;

/** How soon the terminate close policy must have stopped the child after the parent's exit. */
const CHILD_STOP_MS = 5_000;

/** The child's `timeout:`: whole seconds, short, and after the child's startup. */
const CHILD_TIMEOUT_SECONDS = 3;

const MODES = [
	{ label: "durable turn", durableTurn: true },
	{ label: "PI_SUBAGENT_DISABLE_DURABLE_TURN=1", durableTurn: false },
] as const;

async function waitUntil(done: () => boolean, ms: number, what: string): Promise<void> {
	const deadline = Date.now() + ms;

	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
}

function start(t: TestContext, child: ChildScript, durableTurn: boolean, childTimeoutSeconds?: number): ParentRun {
	const run = startBackgroundParent({ child, durableTurn, childTimeoutSeconds });
	t.after(() => {
		run.process.kill("SIGKILL");
		const pid = run.childPid();

		if (pid !== undefined && isAlive(pid)) process.kill(pid, "SIGKILL");
	});

	return run;
}

/** The parent's exit, or a failure naming a hung process. */
async function exitOf(run: ParentRun): Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }> {
	let timer: NodeJS.Timeout | undefined;

	const hung = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new Error(`the pi -p parent did not exit within ${RUN_MS} ms; stderr: ${run.stderr()}`)),
			RUN_MS,
		);
	});

	try {
		return await Promise.race([run.exited, hung]);
	} finally {
		clearTimeout(timer);
	}
}

function launchResult(entries: SessionEntry[]): SessionEntry {
	const result = entries.find((entry) => entry.role === "toolResult" && entry.toolName === "subagent");
	assert.ok(result, "the parent's session holds the subagent tool result");

	return result;
}

/** The child results steered into the parent's session (the durable turn's delivery). */
function steeredResults(entries: SessionEntry[]): SessionEntry[] {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent_result");
}

/** The entry that brought the child's outcome to the parent: the steered result with the durable turn, the tool result without it. */
function outcomeEntry(entries: SessionEntry[], durableTurn: boolean): SessionEntry {
	if (!durableTurn) {
		assert.equal(steeredResults(entries).length, 0, "without the durable turn nothing is steered");

		return launchResult(entries);
	}

	assert.match(launchResult(entries).text, /launched async/, "with the durable turn the launch does not wait");
	const results = steeredResults(entries);
	assert.equal(results.length, 1, "one steered result");

	return results[0];
}

/** The parent ended a turn after the outcome, and its process exited by itself soon after the outcome was recorded. */
function assertExitAfter(
	run: ParentRun,
	entries: SessionEntry[],
	outcome: SessionEntry,
	exit: { code: number | null; at: number },
): void {
	assert.equal(exit.code, 0, run.stderr());
	const last = entries.at(-1);
	assert.ok(last && entries.indexOf(outcome) < entries.indexOf(last), "the parent answered after the outcome");
	assert.match(last.text, new RegExp(PARENT_TURN_END));
	assert.ok(outcome.timestamp, "the outcome entry has a timestamp");
	const ms = exit.at - Date.parse(outcome.timestamp);
	assert.ok(ms < PROMPT_EXIT_MS, `the parent exited ${ms} ms after the outcome`);
	assert.equal(run.stdout().trim(), last.text, "print mode printed the parent's last text");
}

void describe("a real pi -p parent with background children (ticket 15)", () => {
	for (const { label, durableTurn } of MODES) {
		void it(`exits once its last child reported, with the report in its session (${label})`, async (t) => {
			const run = start(t, "report", durableTurn);
			const exit = await exitOf(run);
			const entries = run.parentEntries();
			const outcome = outcomeEntry(entries, durableTurn);

			assert.match(outcome.text, new RegExp(`completed[\\s\\S]*${CHILD_REPORT}`));
			assertExitAfter(run, entries, outcome, exit);
			assert.equal(run.parentRequests().length, 2, "the launch, then one request with the report");
		});

		void it(`exits promptly on SIGTERM while it waits, and its close policy stops the child (${label})`, async (t) => {
			const run = start(t, "stall", durableTurn);
			// The child is in its model call; the parent waits for it, in the held run or in the tool call.
			await waitUntil(() => run.childRequests().length > 0, RUN_MS, "the child's model request");

			if (durableTurn)
				await waitUntil(
					() => run.parentEntries().some((entry) => entry.role === "toolResult"),
					RUN_MS,
					"the launch result",
				);

			await new Promise((resolve) => setTimeout(resolve, 500));
			const childPid = run.childPid();
			assert.ok(childPid !== undefined && isAlive(childPid), "the child runs");
			const signalledAt = Date.now();
			run.process.kill("SIGTERM");
			const exit = await exitOf(run);

			assert.ok(exit.at - signalledAt < PROMPT_EXIT_MS, `exited ${exit.at - signalledAt} ms after SIGTERM`);
			assert.equal(exit.code, SIGTERM_EXIT_CODE, run.stderr());
			await waitUntil(() => !isAlive(childPid), CHILD_STOP_MS, "the child's stop (parent-close-policy: terminate)");
			assert.equal(run.parentRequests().length, 1, "the parent's model was not asked again");
		});

		void it(`gets the time-limit result of a child that ran out of time, then exits (${label})`, async (t) => {
			const run = start(t, "stall", durableTurn, CHILD_TIMEOUT_SECONDS);
			const exit = await exitOf(run);
			const entries = run.parentEntries();
			const outcome = outcomeEntry(entries, durableTurn);

			assert.match(
				outcome.text,
				new RegExp(`ran out of time, so the system stopped it after ${CHILD_TIMEOUT_SECONDS}s`),
			);
			assertExitAfter(run, entries, outcome, exit);
			assert.equal(run.parentRequests().length, 2, "the launch, then one request with the time-limit result");
		});
	}

	void it("answers a child's question live during the durable turn; the child goes on and reports", async (t) => {
		const run = start(t, "ask", true);
		const exit = await exitOf(run);
		const entries = run.parentEntries();
		const outcome = outcomeEntry(entries, true);

		const question = entries.findIndex(
			(entry) => entry.customType === "subagent_message" && entry.text.includes(CHILD_QUESTION),
		);

		assert.ok(question >= 0, "the question reached the parent as a message");
		assert.match(entries[question].text, /· question/);

		const answer = entries.findIndex((entry) => entry.role === "toolResult" && entry.toolName === "subagent_message");
		assert.ok(question < answer && answer < entries.indexOf(outcome), "question, answer, then the report");
		assert.match(entries[answer].text, /^Accepted by import-scout/);

		// The child went on after the answer: three model requests (ask, wait, report), the answer in its report.
		const childRequests = run.childRequests();
		assert.equal(childRequests.length, 3);
		assert.match(
			childRequests[2],
			/The answer to your question m-[0-9a-f]{8} arrived/,
			"the wait returned with the answer",
		);
		assert.match(outcome.text, new RegExp(`completed[\\s\\S]*${CHILD_REPORT}`));
		assert.ok(outcome.text.includes(PARENT_ANSWER), "the child's report holds the parent's answer");
		assertExitAfter(run, entries, outcome, exit);
	});

	void it("declines a child's question without the durable turn: the child asks and ends, and the launch returns needs input", async (t) => {
		const run = start(t, "ask", false);
		const exit = await exitOf(run);
		const entries = run.parentEntries();
		const outcome = outcomeEntry(entries, false);

		assert.match(outcome.text, /requested help and exited/);
		assert.ok(outcome.text.includes(CHILD_QUESTION), "the result carries the question");
		assert.equal(
			entries.filter((entry) => entry.customType === "subagent_message").length,
			0,
			"the question was not sent as a message",
		);
		assert.equal(run.childRequests().length, 1, "the child's run ended with its question");
		assertExitAfter(run, entries, outcome, exit);
	});
});
