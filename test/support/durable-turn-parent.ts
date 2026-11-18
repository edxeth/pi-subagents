import { spawnSync } from "node:child_process";
import { it, type TestContext } from "node:test";
import {
	CHILD_REPORT,
	type ChildScript,
	PARENT_TURN_END,
	type ParentRun,
	type SessionEntry,
	type StreamPastReport,
	startBackgroundParent,
} from "./background-parent-process.ts";
import { assert } from "./index.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";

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
 *
 * A watched parent (a background child that is itself a parent) is also
 * watched the way its caller watches it, and its caller's watcher must not
 * take the last text of a run that is still open for a finished answer: not
 * while the run holds for its child (ticket 15), and not while it answers a
 * report that came in as it ended a turn (issue 17).
 */

export const SIGTERM_EXIT_CODE = 143;

/** A whole parent run: two Pi CLI startups (parent and child) and the child's work, generous for a loaded machine. */
export const RUN_MS = 60_000;

/** How soon the parent must exit once its last result is in its session, or after SIGTERM: a print-mode dispose, plus slack. */
const PROMPT_EXIT_MS = 5_000;

/** How soon the terminate close policy must have stopped the child after the parent's exit. */
const CHILD_STOP_MS = 5_000;

/** The child's `timeout:`: whole seconds, short, and after the child's startup. */
const CHILD_TIMEOUT_SECONDS = 3;

/** How long a watched parent holds before the test stops it: several watcher polls past the 1 s terminal-summary grace. */
export const WATCHED_HOLD_MS = 4_000;

export async function waitUntil(done: () => boolean, ms: number, what: string): Promise<void> {
	const deadline = Date.now() + ms;

	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

/**
 * Whether a process runs: `ps` lists it and it is no zombie. A runner that reaps orphans late (the quality gate's
 * supervisor) keeps a stopped child of the parent as a zombie, for which `kill(pid, 0)` still succeeds (test/AGENTS.md).
 */
export function isLive(pid: number): boolean {
	// `ps` exits 1 for a pid that is gone, with no output.
	const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

	return stat !== "" && !stat.startsWith("Z");
}

export function start(
	t: TestContext,
	child: ChildScript,
	durableTurn: boolean,
	childTimeoutSeconds?: number,
	watched = false,
	streamPastReport?: StreamPastReport,
	childClosePolicy?: "continue",
): ParentRun {
	const run = startBackgroundParent({
		child,
		durableTurn,
		childTimeoutSeconds,
		watched,
		streamPastReport,
		childClosePolicy,
	});

	t.after(() => {
		run.process.kill("SIGKILL");
		const pid = run.childPid();

		if (pid !== undefined && isLive(pid)) process.kill(pid, "SIGKILL");
	});

	return run;
}

/** A watched parent under its caller's real watcher, and the signals that watcher sent it. */
export interface CallerWatch {
	signals: { signal: NodeJS.Signals; at: number }[];
	watching: Promise<SubagentResult>;
}

/** Watch a watched parent as its caller does: the real background watcher, which reaps a stable last text of an auto-exit child. */
export function watchAsCaller(run: ParentRun): CallerWatch {
	const sessionFile = run.sessionFile;
	assert.ok(sessionFile, "the watched parent has a session file");
	const signals: CallerWatch["signals"] = [];

	const watched: RunningSubagent = {
		id: "watched-parent",
		name: "watched-parent",
		task: "Delegate the import mapping to scout.",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile,
		childProcess: run.process,
		// Every background launch sets it: the watcher reaps a stable final text of an auto-exit child.
		autoExit: true,
	};

	const watching = watchBackgroundSubagentWithRuntime(
		watched,
		{
			cleanupNoSessionSessionFile() {},
			terminateBackgroundChildProcess(_running, signal) {
				signals.push({ signal, at: Date.now() });
				run.process.kill(signal);
			},
		},
		new AbortController().signal,
		// The fixture parent is not a group leader: probe its own pid where the watcher probes the group.
		{ processProbe: { platform: process.platform, kill: (pid, signal) => process.kill(Math.abs(pid), signal) } },
	);

	return { signals, watching };
}

/** The index of the parent's assistant entry with exactly this text, or -1. */
export function assistantEntry(entries: SessionEntry[], text: string): number {
	return entries.findIndex((entry) => entry.role === "assistant" && entry.text === text);
}

/** The parent's exit, or a failure naming a hung process. */
export async function exitOf(
	run: ParentRun,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }> {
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
export function outcomeEntry(entries: SessionEntry[], durableTurn: boolean): SessionEntry {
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
export function assertExitAfter(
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

/**
 * The cases every parent passes with the durable turn and without it. Each mode registers them from its own test
 * file, so the two modes run in separate processes at the same time.
 */
export function registerParentLifecycleCases(label: string, durableTurn: boolean): void {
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
		assert.ok(childPid !== undefined && isLive(childPid), "the child runs");
		const signalledAt = Date.now();
		run.process.kill("SIGTERM");
		const exit = await exitOf(run);

		assert.ok(exit.at - signalledAt < PROMPT_EXIT_MS, `exited ${exit.at - signalledAt} ms after SIGTERM`);
		assert.equal(exit.code, SIGTERM_EXIT_CODE, run.stderr());
		await waitUntil(() => !isLive(childPid), CHILD_STOP_MS, "the child's stop (parent-close-policy: terminate)");
		assert.equal(run.parentRequests().length, 1, "the parent's model was not asked again");
	});

	void it(`exits promptly on SIGTERM while it waits for a parent-close-policy: continue child, which keeps running (${label})`, async (t) => {
		const run = start(t, "stall", durableTurn, undefined, false, undefined, "continue");
		await waitUntil(() => run.childRequests().length > 0, RUN_MS, "the child's model request");

		if (durableTurn)
			await waitUntil(
				() => run.parentEntries().some((entry) => entry.role === "toolResult"),
				RUN_MS,
				"the launch result",
			);

		await new Promise((resolve) => setTimeout(resolve, 500));
		const childPid = run.childPid();
		assert.ok(childPid !== undefined && isLive(childPid), "the child runs");
		const signalledAt = Date.now();
		run.process.kill("SIGTERM");
		const exit = await exitOf(run);

		assert.ok(exit.at - signalledAt < PROMPT_EXIT_MS, `exited ${exit.at - signalledAt} ms after SIGTERM`);
		assert.equal(exit.code, SIGTERM_EXIT_CODE, run.stderr());
		await new Promise((resolve) => setTimeout(resolve, CHILD_STOP_MS));
		assert.ok(isLive(childPid), "the child keeps running (parent-close-policy: continue)");
	});

	void it(`gets the time-limit result of a child that ran out of time, then exits (${label})`, async (t) => {
		const run = start(t, "stall", durableTurn, CHILD_TIMEOUT_SECONDS);
		const exit = await exitOf(run);
		const entries = run.parentEntries();
		const outcome = outcomeEntry(entries, durableTurn);

		// The elapsed time in the text is measured, so a busy machine adds to it: the limit is its lower bound only.
		const stopped = new RegExp(
			`ran out of time, so the system stopped it after (\\d+)s\\. Its agent file sets a limit of ${CHILD_TIMEOUT_SECONDS}s for the whole run`,
		).exec(outcome.text);

		assert.ok(stopped, outcome.text);
		assert.ok(Number(stopped[1]) >= CHILD_TIMEOUT_SECONDS, `stopped after ${stopped[1]}s, before the limit`);
		assertExitAfter(run, entries, outcome, exit);
		assert.equal(run.parentRequests().length, 2, "the launch, then one request with the time-limit result");
	});
}
