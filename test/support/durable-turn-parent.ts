import { refuseWrapUpRestart } from "./wrap-up-restart.ts";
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
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";

export const SIGTERM_EXIT_CODE = 143;

const RUN_MS = 60_000;

// WARNING: compare the time the parent waited with nothing to do, never wall time: on a loaded machine its own last steps take longer than this.
const PROMPT_EXIT_IDLE_MS = 5_000;

const CHILD_TIMEOUT_SECONDS = 3;

export const WATCHED_POLLS = 4;

async function waitUntil(done: () => boolean, ms: number, what: string) {
	const deadline = Date.now() + ms;

	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function until(done: () => boolean) {
	while (!done()) {
		// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

export function isLive(pid: number) {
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
) {
	const run = startBackgroundParent({
		child,
		durableTurn,
		childTimeoutSeconds,
		watched,
		streamPastReport,
		childClosePolicy,
	});

	t.after(() => {
		if (run.process.exitCode === null && run.process.signalCode === null) {
			t.diagnostic(`the pi -p parent was still running at the end of the test; stderr: ${run.stderr()}`);
		}

		run.process.kill("SIGKILL");
		const pid = run.childPid();

		if (pid !== undefined && isLive(pid)) process.kill(pid, "SIGKILL");
	});

	return run;
}

interface CallerWatch {
	signals: { signal: NodeJS.Signals; at: number }[];
	watching: Promise<SubagentResult>;
}

export function watchAsCaller(run: ParentRun) {
	const sessionFile = run.sessionFile;
	assert.ok(sessionFile, "the watched parent has a session file");
	const signals: CallerWatch["signals"] = [];
	let polls = 0;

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
		autoExit: true,
	};

	const watching = watchBackgroundSubagentWithRuntime(
		watched,
		{
			restartForTimeoutWrapUp: refuseWrapUpRestart,
			terminateBackgroundChildProcess(_running, signal) {
				signals.push({ signal, at: Date.now() });
				run.process.kill(signal);
			},
		},
		new AbortController().signal,
		{
			processProbe: { platform: process.platform, kill: (pid, signal) => process.kill(Math.abs(pid), signal) },
			onPoll: () => {
				polls += 1;
			},
		},
	);

	return { signals, watching, polls: () => polls };
}

export function assistantEntry(entries: SessionEntry[], text: string) {
	return entries.findIndex((entry) => entry.role === "assistant" && entry.text === text);
}

export function exitOf(run: ParentRun) {
	return run.exited;
}

async function runningChildOf(run: ParentRun, durableTurn: boolean) {
	const waits = () => run.childRequests().length > 0 && (!durableTurn || run.settleBoundaries() > 0);
	await until(() => waits() || run.process.exitCode !== null);
	const childPid = run.childPid();
	assert.ok(waits() && childPid !== undefined && isLive(childPid), `the parent waits for its child; ${run.stderr()}`);

	return childPid;
}

function assertPromptExit(run: ParentRun, since: number, event: string) {
	const idleMs = run.idleMsSince(since);
	assert.ok(idleMs < PROMPT_EXIT_IDLE_MS, `the parent sat idle for ${idleMs} ms between ${event} and its exit`);
}

function launchResult(entries: SessionEntry[]) {
	const result = entries.find((entry) => entry.role === "toolResult" && entry.toolName === "subagent");
	assert.ok(result, "the parent's session holds the subagent tool result");

	return result;
}

function steeredResults(entries: SessionEntry[]) {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent_result");
}

export function outcomeEntry(entries: SessionEntry[], durableTurn: boolean) {
	if (!durableTurn) {
		assert.equal(steeredResults(entries).length, 0, "without the durable turn nothing is steered");

		return launchResult(entries);
	}

	assert.match(launchResult(entries).text, /launched async/, "with the durable turn the launch does not wait");
	const results = steeredResults(entries);
	assert.equal(results.length, 1, "one steered result");

	return results[0];
}

export function assertExitAfter(
	run: ParentRun,
	entries: SessionEntry[],
	outcome: SessionEntry,
	exit: { code: number | null },
) {
	assert.equal(exit.code, 0, run.stderr());
	const last = entries.at(-1);
	assert.ok(last && entries.indexOf(outcome) < entries.indexOf(last), "the parent answered after the outcome");
	assert.match(last.text, new RegExp(PARENT_TURN_END));
	assert.ok(outcome.timestamp, "the outcome entry has a timestamp");
	assertPromptExit(run, Date.parse(outcome.timestamp), "the outcome");
	assert.equal(run.stdout().trim(), last.text, "print mode printed the parent's last text");
}

export function registerParentLifecycleCases(label: string, durableTurn: boolean) {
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
		const childPid = await runningChildOf(run, durableTurn);
		const signalledAt = Date.now();
		run.process.kill("SIGTERM");
		const exit = await exitOf(run);

		assert.equal(exit.code, SIGTERM_EXIT_CODE, run.stderr());
		assertPromptExit(run, signalledAt, "SIGTERM");
		// WARNING: a stalled child ends only when the parent stops it, so a missing stop shows as a hung test.
		await until(() => !isLive(childPid));
		assert.equal(run.parentRequests().length, 1, "the parent's model was not asked again");
	});

	void it(`exits promptly on SIGTERM while it waits for a parent-close-policy: continue child, which keeps running (${label})`, async (t) => {
		const run = start(t, "stall", durableTurn, undefined, false, undefined, "continue");
		const childPid = await runningChildOf(run, durableTurn);
		const signalledAt = Date.now();
		run.process.kill("SIGTERM");
		const exit = await exitOf(run);

		assert.equal(exit.code, SIGTERM_EXIT_CODE, run.stderr());
		assertPromptExit(run, signalledAt, "SIGTERM");
		process.kill(childPid, "SIGWINCH");
		await until(() => run.childSignals().includes("SIGWINCH") || !isLive(childPid));
		assert.deepEqual(run.childSignals(), ["SIGWINCH"], "the parent sent the child no SIGTERM");
		assert.ok(isLive(childPid), "the child keeps running (parent-close-policy: continue)");
	});

	void it(`gets the time-limit result of a child that ran out of time, then exits (${label})`, async (t) => {
		const run = start(t, "stall", durableTurn, CHILD_TIMEOUT_SECONDS);
		const exit = await exitOf(run);
		const entries = run.parentEntries();
		const outcome = outcomeEntry(entries, durableTurn);

		const stopped = new RegExp(
			`ran out of time, so the system stopped it after (\\d+)s\\. Its agent file sets a limit of ${CHILD_TIMEOUT_SECONDS}s for the whole run`,
		).exec(outcome.text);

		assert.ok(stopped, outcome.text);
		assert.ok(Number(stopped[1]) >= CHILD_TIMEOUT_SECONDS, `stopped after ${stopped[1]}s, before the limit`);
		assertExitAfter(run, entries, outcome, exit);
		assert.equal(run.parentRequests().length, 2, "the launch, then one request with the time-limit result");
	});
}
