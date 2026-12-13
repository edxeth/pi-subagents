import { readWorktreeSidecar } from "../session/worktree-sidecar.ts";
import { keptForContinuedChildrenReason, readContinuedChildren } from "../worktree/keep-marker.ts";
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

export interface WorktreeRunEndOptions extends StopProofOptions {
	captureHooks?: CaptureHooks;
	onTakeOver?: (phase: RunEndPhaseKind) => void;
}

type RunEndPhase =
	| { kind: "watching" }
	| { kind: "awaiting-proof" }
	| { kind: "capturing"; settled: Promise<WorktreeRunEndReport> }
	| { kind: "done" }
	| { kind: "given-up"; note: string; relinquished: Promise<string> };

type RunEndPhaseKind = RunEndPhase["kind"];

interface RunEnd {
	phase: RunEndPhase;
	startFailure?: string;
	deadline?: { at: number; reason: string };
	work: Set<Promise<void>>;
	onTakeOver?: (phase: RunEndPhaseKind) => void;
}

declare global {
	var piSubagentsWorktreeRunEndsV1: WeakMap<RunningChildWorktree, RunEnd> | undefined;
}

const runEnds = (globalThis.piSubagentsWorktreeRunEndsV1 ??= new WeakMap());

function runEndOf(worktree: RunningChildWorktree) {
	const existing = runEnds.get(worktree);

	if (existing) return existing;

	const created: RunEnd = { phase: { kind: "watching" }, work: new Set() };

	runEnds.set(worktree, created);

	return created;
}

function phaseOf(runEnd: RunEnd) {
	return runEnd.phase.kind;
}

async function givenUpNote(runEnd: RunEnd) {
	const { phase } = runEnd;

	return phase.kind === "given-up" ? `${phase.note}${await phase.relinquished}` : undefined;
}

function withReport(result: SubagentResult, report: WorktreeRunEndReport) {
	return { ...result, worktreeRunEnd: report } satisfies SubagentResult;
}

async function relinquishRecords(runEnd: RunEnd, worktree: RunningChildWorktree, writeStopping: boolean) {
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

function giveUp(runEnd: RunEnd, worktree: RunningChildWorktree, note: string, writeStopping: boolean) {
	const relinquished = Promise.resolve().then(() => relinquishRecords(runEnd, worktree, writeStopping));

	runEnd.phase = { kind: "given-up", note, relinquished };

	return relinquished;
}

async function releaseClaim(context: HandBackContext) {
	if (context.claimEnded) return "";

	try {
		await context.worktree.claim.release();

		return "";
	} catch (error) {
		return `\n\nReleasing the claim of ${context.worktree.recordsFolder} failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

type Verdict = { capture: true } | { capture: false; note: string };

async function unprovenStopReason(
	running: RunningSubagent,
	worktree: RunningChildWorktree,
	result: SubagentResult,
	options: StopProofOptions,
) {
	try {
		const proof = await proveStopped(running, worktree, result, options);

		return proof.proven ? undefined : proof.reason;
	} catch (error) {
		return `proving it failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

async function judgeRunEnd(context: HandBackContext, result: SubagentResult, options: StopProofOptions) {
	const { running, worktree } = context;

	try {
		context.sidecar = running.noSession ? null : readWorktreeSidecar(running.sessionFile);
	} catch (error) {
		const reason = `nothing was captured, because the worktree sidecar cannot be used: ${error instanceof Error ? error.message : String(error)}`;

		return { capture: false, note: keptFolderNote(worktree, reason) } satisfies Verdict;
	}

	const unproven = await unprovenStopReason(running, worktree, result, options);

	try {
		const continued = await readContinuedChildren(worktree.recordsFolder);

		if (continued === undefined) {
			return unproven === undefined
				? ({ capture: true } satisfies Verdict)
				: ({ capture: false, note: unprovenNote(worktree, unproven) } satisfies Verdict);
		}

		const { worktreePath, branch } = worktree.record;
		const kept = keptForContinuedChildrenReason(worktreePath, branch, continued);
		const stop = unproven === undefined ? "" : `. The child is also not proven stopped: ${unproven}`;

		return { capture: false, note: keptFolderNote(worktree, `${kept}${stop}`) } satisfies Verdict;
	} catch (error) {
		if (unproven !== undefined) return { capture: false, note: unprovenNote(worktree, unproven) } satisfies Verdict;

		const reason = `nothing was captured, because reading its keep records in ${worktree.recordsFolder} failed: ${error instanceof Error ? error.message : String(error)}`;

		return { capture: false, note: keptFolderNote(worktree, reason) } satisfies Verdict;
	}
}

async function keepUncaptured(worktree: RunningChildWorktree, note: string) {
	try {
		await setWorktreeState(worktree, "stopping");

		return { note } satisfies WorktreeRunEndReport;
	} catch (error) {
		return {
			note: `${note}\n\nWriting the record in ${worktree.recordsFolder} as stopping failed: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies WorktreeRunEndReport;
	}
}

async function giveUpAtDeadline(runEnd: RunEnd, worktree: RunningChildWorktree, reason: string) {
	const note = keptFolderNote(
		worktree,
		`nothing was captured, because ${reason} before the capture could start. Its records stay for the leftover sweep or a resume, which act only once the child is proven stopped.`,
	);

	return `${note}${await giveUp(runEnd, worktree, note, true)}`;
}

async function settleRunEnd(context: HandBackContext, verdict: Verdict, options: WorktreeRunEndOptions) {
	let report: WorktreeRunEndReport;

	try {
		report = verdict.capture
			? await captureAndHandBack(context, options.captureHooks)
			: await keepUncaptured(context.worktree, verdict.note);
	} catch (error) {
		report = { note: runEndFailureNote(context.worktree, error instanceof Error ? error.message : String(error)) };
	}

	return { ...report, note: `${report.note}${await releaseClaim(context)}` } satisfies WorktreeRunEndReport;
}

export async function finishWorktreeRun(
	running: RunningSubagent,
	result: SubagentResult,
	options: WorktreeRunEndOptions = {},
) {
	const { worktree } = running;

	if (!worktree) return result;

	const runEnd = runEndOf(worktree);
	const startNote = runEnd.startFailure ? `\n\n${runEnd.startFailure}` : "";

	if (phaseOf(runEnd) === "given-up") return withReport(result, { note: `${await givenUpNote(runEnd)}${startNote}` });

	runEnd.phase = { kind: "awaiting-proof" };

	const context: HandBackContext = { running, worktree, sidecar: null, claimEnded: false };
	const verdict = await judgeRunEnd(context, result, options);

	if (phaseOf(runEnd) === "given-up") return withReport(result, { note: `${await givenUpNote(runEnd)}${startNote}` });

	if (verdict.capture && runEnd.deadline && Date.now() >= runEnd.deadline.at) {
		return withReport(result, {
			note: `${await giveUpAtDeadline(runEnd, worktree, runEnd.deadline.reason)}${startNote}`,
		});
	}

	const settling = settleRunEnd(context, verdict, options);

	// WARNING: set the phase before any await, or a give-up releases the claim under the running capture.
	runEnd.phase = { kind: "capturing", settled: settling };

	try {
		const report = await settling;

		return withReport(result, { ...report, note: `${report.note}${startNote}` });
	} finally {
		runEnd.phase = { kind: "done" };
	}
}

export async function watchWorktreeRun(
	running: RunningSubagent,
	watch: () => Promise<SubagentResult>,
	options: WorktreeRunEndOptions = {},
) {
	const { worktree } = running;

	if (!worktree) return watch();

	const runEnd: RunEnd = { phase: { kind: "watching" }, work: new Set(), onTakeOver: options.onTakeOver };

	runEnds.set(worktree, runEnd);

	const watching = watch();

	const marking = setWorktreeState(worktree, "running").catch((error) => {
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

async function takeOver(worktree: RunningChildWorktree, note: string, writeStopping: boolean) {
	const runEnd = runEndOf(worktree);
	const { phase } = runEnd;

	runEnd.onTakeOver?.(phase.kind);

	if (phase.kind === "capturing") {
		await phase.settled;

		return "";
	}

	if (phase.kind === "given-up") return phase.relinquished;

	if (phase.kind === "done") return "";

	return giveUp(runEnd, worktree, note, writeStopping);
}

export async function withinWorktreeRun(running: RunningSubagent, work: () => Promise<void>) {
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

export async function abandonWorktreeRun(running: RunningSubagent, reason: string) {
	const { worktree } = running;

	if (!worktree) return;

	const failure = await takeOver(worktree, unprovenNote(worktree, reason), true);

	if (failure !== "") throw new Error(failure.trim());
}

export async function handOverWorktreeRun(running: RunningSubagent) {
	const { worktree } = running;

	if (!worktree) return;

	const note = `The parent session shut down while this child kept running (parent-close-policy: continue), so its worktree ${worktree.record.worktreePath} (branch \`${worktree.record.branch}\`) was left to the leftover sweep: nothing was captured, and the records stay as they were.`;

	const failure = await takeOver(worktree, note, false);

	if (failure !== "") throw new Error(failure.trim());
}

export function limitWorktreeRunEnd(running: RunningSubagent, at: number, reason: string) {
	if (running.worktree) runEndOf(running.worktree).deadline = { at, reason };
}
