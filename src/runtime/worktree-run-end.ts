import { readWorktreeSidecar } from "../session/worktree-sidecar.ts";
import type { RunningChildWorktree, RunningSubagent, SubagentResult, WorktreeRunEndReport } from "../types.ts";
import type { CaptureHooks } from "../worktree/capture.ts";
import {
	captureAndHandBack,
	type HandBackContext,
	keptFolderNote,
	runEndFailureNote,
	unprovenNote,
} from "./worktree-handback.ts";
import { recordWritesSettled, setWorktreeState } from "./worktree-record-writes.ts";
import { proveStopped, type StopProofOptions } from "./worktree-stop-proof.ts";

/**
 * The end of a worktree child's run (plan decisions 4, 6, 7, 9): prove that
 * the child stopped, capture its worktree, attach the handoff block to its
 * result before the outcome is routed, and give up the claim. An unproven
 * stop captures nothing and keeps the folder, and the outcome says why and
 * names the folder.
 *
 * The parent may give a run up (its shutdown budget ran out, its watcher
 * failed, or it left a `parent-close-policy: continue` child running) only
 * while the run end has done nothing destructive; a capture in flight is
 * waited for instead, and no capture starts after the shutdown deadline. A
 * run given up writes nothing more and captures nothing.
 *
 * The watchers loop over the generations of one run, so the gap of a timeout
 * report-only restart never reaches this module: the claim stays held and
 * nothing is captured until the run ends.
 */

export interface WorktreeRunEndOptions extends StopProofOptions {
	/** Test seam, unset in production: passed to the capture, so a test can hold it in flight. */
	captureHooks?: CaptureHooks;
}

/**
 * Where a run end is. In `watching` and `awaiting-proof` nothing destructive
 * ran, so the parent may give the run up; in `capturing` the run end owns the
 * record and the claim until it released the claim, so the parent waits for
 * `settled`; `given-up` holds what the outcome says instead, and
 * `relinquished` settles once the records are given up (empty, or the
 * failure). Disabling the capture is not giving up ownership: every caller
 * that gives a run up awaits `relinquished`.
 */
type RunEndPhase =
	| { kind: "watching" }
	| { kind: "awaiting-proof" }
	| { kind: "capturing"; settled: Promise<WorktreeRunEndReport> }
	| { kind: "done" }
	| { kind: "given-up"; note: string; relinquished: Promise<string> };

interface RunEnd {
	phase: RunEndPhase;
	/** Why marking the record as running failed; the outcome reports it. */
	startFailure?: string;
	/** The parent's shutdown deadline: no capture starts after it. */
	deadline?: { at: number; reason: string };
	/** Work of the run in the worktree outside the run end (a timeout restart); giving the run up drains it first. */
	work: Set<Promise<void>>;
}

declare global {
	/**
	 * Kept across module evaluations like `piSubagentsOutstandingWorkV1`: after
	 * a parent `/reload`, the new evaluation's parent exit must find the run
	 * end the old watcher owns.
	 */
	var piSubagentsWorktreeRunEndsV1: WeakMap<RunningChildWorktree, RunEnd> | undefined;
}

const runEnds = (globalThis.piSubagentsWorktreeRunEndsV1 ??= new WeakMap());

function runEndOf(worktree: RunningChildWorktree): RunEnd {
	const existing = runEnds.get(worktree);

	if (existing) return existing;

	const created: RunEnd = { phase: { kind: "watching" }, work: new Set() };

	runEnds.set(worktree, created);

	return created;
}

/** The phase of a run end, read afresh: a take-over can change it at every await. */
function phaseOf(runEnd: RunEnd): RunEndPhase["kind"] {
	return runEnd.phase.kind;
}

/** The note of a run the parent gave up, with any failure to give up its records; read afresh, because the phase can change at every await. */
async function givenUpNote(runEnd: RunEnd): Promise<string | undefined> {
	const { phase } = runEnd;

	return phase.kind === "given-up" ? `${phase.note}${await phase.relinquished}` : undefined;
}

function withReport(result: SubagentResult, report: WorktreeRunEndReport): SubagentResult {
	return { ...result, worktreeRunEnd: report };
}

/**
 * Give up the records of a run: drain its work in the worktree and its record
 * writes, write `stopping` when asked, then release the claim, which is
 * attempted whatever failed before. Returns "" or the failures.
 */
async function relinquishRecords(
	runEnd: RunEnd,
	worktree: RunningChildWorktree,
	writeStopping: boolean,
): Promise<string> {
	const failures: string[] = [];

	await Promise.allSettled(runEnd.work);
	await recordWritesSettled(worktree);

	if (writeStopping) {
		try {
			await setWorktreeState(worktree, "stopping");
		} catch (error) {
			failures.push(`writing the record as stopping failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	try {
		await worktree.claim.release();
	} catch (error) {
		failures.push(`releasing the claim failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	return failures.length === 0
		? ""
		: `\n\nGiving up the records in ${worktree.recordsFolder} failed: ${failures.join("; ")}`;
}

/** Give the run up with `note` as its outcome: the phase changes now, and the records are given up right after. */
function giveUp(runEnd: RunEnd, worktree: RunningChildWorktree, note: string, writeStopping: boolean): Promise<string> {
	// Started on a microtask, so the phase below is set before any of it runs.
	const relinquished = Promise.resolve().then(() => relinquishRecords(runEnd, worktree, writeStopping));

	runEnd.phase = { kind: "given-up", note, relinquished };

	return relinquished;
}

/** Give up the claim unless the records folder went with it; a failed release is reported, never hidden. */
async function releaseClaim(context: HandBackContext): Promise<string> {
	if (context.claimEnded) return "";

	try {
		await context.worktree.claim.release();

		return "";
	} catch (error) {
		return `\n\nReleasing the claim of ${context.worktree.recordsFolder} failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** Whether the run end may capture; when not, the note says why the folder stays. */
type Verdict = { capture: true } | { capture: false; note: string };

async function judgeRunEnd(
	context: HandBackContext,
	result: SubagentResult,
	options: StopProofOptions,
): Promise<Verdict> {
	const { running, worktree } = context;

	try {
		context.sidecar = running.noSession ? null : readWorktreeSidecar(running.sessionFile);
	} catch (error) {
		const reason = `nothing was captured, because the worktree sidecar cannot be used: ${error instanceof Error ? error.message : String(error)}`;

		return { capture: false, note: keptFolderNote(worktree, reason) };
	}

	try {
		const proof = await proveStopped(running, worktree, result, options);

		return proof.proven ? { capture: true } : { capture: false, note: unprovenNote(worktree, proof.reason) };
	} catch (error) {
		const reason = `proving it failed: ${error instanceof Error ? error.message : String(error)}`;

		return { capture: false, note: unprovenNote(worktree, reason) };
	}
}

/** Keep the folder uncaptured: the record says `stopping` for the sweep, and the claim is released afterwards. */
async function keepUncaptured(worktree: RunningChildWorktree, note: string): Promise<WorktreeRunEndReport> {
	try {
		await setWorktreeState(worktree, "stopping");

		return { note };
	} catch (error) {
		return {
			note: `${note}\n\nWriting the record in ${worktree.recordsFolder} as stopping failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** The proof came after the shutdown deadline: give the run up instead of starting a capture. */
async function giveUpAtDeadline(runEnd: RunEnd, worktree: RunningChildWorktree, reason: string): Promise<string> {
	const note = keptFolderNote(
		worktree,
		`nothing was captured, because ${reason} before the capture could start. Its records stay for the leftover sweep or a resume, which act only once the child is proven stopped.`,
	);

	return `${note}${await giveUp(runEnd, worktree, note, true)}`;
}

/** Capture and hand back, or keep the folder; then release the claim. The phase says `capturing` throughout. */
async function settleRunEnd(context: HandBackContext, verdict: Verdict, options: WorktreeRunEndOptions) {
	let report: WorktreeRunEndReport;

	try {
		report = verdict.capture
			? await captureAndHandBack(context, options.captureHooks)
			: await keepUncaptured(context.worktree, verdict.note);
	} catch (error) {
		report = { note: runEndFailureNote(context.worktree, error instanceof Error ? error.message : String(error)) };
	}

	return { ...report, note: `${report.note}${await releaseClaim(context)}` };
}

/**
 * End a worktree child's run: capture and hand back, or keep the folder and
 * say why. A result of a child without a worktree passes through unchanged.
 * The claim is released at the end, also when something failed.
 */
export async function finishWorktreeRun(
	running: RunningSubagent,
	result: SubagentResult,
	options: WorktreeRunEndOptions = {},
): Promise<SubagentResult> {
	const { worktree } = running;

	if (!worktree) return result;

	const runEnd = runEndOf(worktree);
	const startNote = runEnd.startFailure ? `\n\n${runEnd.startFailure}` : "";

	// Checked without an await before the phase change below, so a take-over cannot slip in between.
	if (phaseOf(runEnd) === "given-up") return withReport(result, { note: `${await givenUpNote(runEnd)}${startNote}` });

	runEnd.phase = { kind: "awaiting-proof" };

	const context: HandBackContext = { running, worktree, sidecar: null, claimEnded: false };
	const verdict = await judgeRunEnd(context, result, options);

	// From here to the phase change below nothing awaits unless the run was given up: the parent gives a run up only before it.
	if (phaseOf(runEnd) === "given-up") return withReport(result, { note: `${await givenUpNote(runEnd)}${startNote}` });

	if (verdict.capture && runEnd.deadline && Date.now() >= runEnd.deadline.at) {
		return withReport(result, {
			note: `${await giveUpAtDeadline(runEnd, worktree, runEnd.deadline.reason)}${startNote}`,
		});
	}

	const settling = settleRunEnd(context, verdict, options);

	// Set before any await: a give-up that comes now waits for this capture instead of releasing the claim under it.
	runEnd.phase = { kind: "capturing", settled: settling };

	try {
		const report = await settling;

		return withReport(result, { ...report, note: `${report.note}${startNote}` });
	} finally {
		runEnd.phase = { kind: "done" };
	}
}

/**
 * Watch a worktree child's run and end it: the record says `running` while
 * the watcher runs, and the run end follows the watcher's result. A watcher
 * that fails still gives up the claim; the folder then stays.
 */
export async function watchWorktreeRun(
	running: RunningSubagent,
	watch: () => Promise<SubagentResult>,
	options: WorktreeRunEndOptions = {},
): Promise<SubagentResult> {
	const { worktree } = running;

	if (!worktree) return watch();

	const runEnd: RunEnd = { phase: { kind: "watching" }, work: new Set() };

	runEnds.set(worktree, runEnd);

	// The watch starts before any await, so a kill or parent exit that lands now reaches the watcher.
	const watching = watch();

	const marking = setWorktreeState(worktree, "running").catch((error) => {
		// The child runs whatever its record says, so the watch goes on; the outcome reports the failure.
		runEnd.startFailure = `Marking the record in ${worktree.recordsFolder} as running failed: ${error instanceof Error ? error.message : String(error)}`;
	});

	let result: SubagentResult;

	try {
		result = await watching;
	} catch (error) {
		await marking;
		await abandonWorktreeRun(
			running,
			`watching the child failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	}

	await marking;

	return finishWorktreeRun(running, result, options);
}

/**
 * Take a run end over for the parent with `note` as its outcome, and settle
 * once its records are given up: by this call, or by the earlier give-up it
 * waits for. A capture in flight is waited for instead; that run end releases
 * the claim itself and reports its own failures. Returns "" or the failures.
 */
async function takeOver(worktree: RunningChildWorktree, note: string, writeStopping: boolean): Promise<string> {
	const runEnd = runEndOf(worktree);
	const { phase } = runEnd;

	if (phase.kind === "capturing") {
		await phase.settled;

		return "";
	}

	if (phase.kind === "given-up") return phase.relinquished;

	if (phase.kind === "done") return "";

	return giveUp(runEnd, worktree, note, writeStopping);
}

/**
 * Run `work` in the worktree of a run the parent still owns (a timeout
 * restart and its record writes). A run the parent gave up, or whose run end
 * started, gets no new work: the call fails and names the folder. Giving the
 * run up waits for work in flight before it releases the claim.
 */
export async function withinWorktreeRun(running: RunningSubagent, work: () => Promise<void>): Promise<void> {
	const { worktree } = running;

	if (!worktree) return work();

	const runEnd = runEndOf(worktree);

	if (runEnd.phase.kind !== "watching") {
		throw new Error(
			`the parent no longer owns the child worktree ${worktree.record.worktreePath} (its run was given up or ended), so nothing more runs in it`,
		);
	}

	const pending = work();

	runEnd.work.add(pending);

	try {
		await pending;
	} finally {
		runEnd.work.delete(pending);
	}
}

/**
 * Give up a run whose end the parent cannot wait for (its shutdown budget ran
 * out, or its watcher failed): the record says `stopping`, the claim is
 * released so the leftover sweep can take it, and nothing is captured.
 */
export async function abandonWorktreeRun(running: RunningSubagent, reason: string): Promise<void> {
	const { worktree } = running;

	if (!worktree) return;

	const failure = await takeOver(worktree, unprovenNote(worktree, reason), true);

	if (failure !== "") throw new Error(failure.trim());
}

/**
 * Hand a child that `parent-close-policy: continue` leaves running over to
 * the leftover sweep at parent shutdown: the claim is released, the record
 * keeps what it says, and the old watcher starts no timeout restart and
 * writes, captures, and removes nothing when the child's run ends later. The
 * hand-over never stops the child.
 */
export async function handOverWorktreeRun(running: RunningSubagent): Promise<void> {
	const { worktree } = running;

	if (!worktree) return;

	const note = `The parent session shut down while this child kept running (parent-close-policy: continue), so its worktree ${worktree.record.worktreePath} (branch \`${worktree.record.branch}\`) was left to the leftover sweep: nothing was captured, and the records stay as they were.`;

	// Work in flight (a timeout restart) and record writes land before the claim goes, never under the next holder.
	const failure = await takeOver(worktree, note, false);

	if (failure !== "") throw new Error(failure.trim());
}

/** Set the parent's shutdown deadline for a run end: a proof that arrives later gives the run up instead of capturing. */
export function limitWorktreeRunEnd(running: RunningSubagent, at: number, reason: string): void {
	if (running.worktree) runEndOf(running.worktree).deadline = { at, reason };
}
