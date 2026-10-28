import type { CustomMessageEntryDraft, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearDurableWaitMarker, writeDurableWaitMarker } from "../session/durable-wait-marker.ts";
import { runningJobCount, subscribeJobs } from "./background-jobs.ts";
import { outstandingWork } from "./outstanding-work.ts";

/**
 * The durable turn of a print-mode parent (ticket 15; ADR 0006, "Delivery by
 * receiver state"). A `pi -p` (or `--mode json`) session runs one prompt: Pi
 * settles the run once the model ends a turn with nothing queued, and print
 * mode then disposes the session and returns (`modes/print-mode.js`). So a
 * print-mode parent that launched children without waiting would exit before
 * their reports arrive. The durable turn keeps the run open instead: when the
 * model ends a turn while children that report to this session still run,
 * this `agent_before_settle` handler holds the run until something is queued
 * for it, and Pi continues the run with the queued steers, one per turn under
 * the default `steeringMode: one-at-a-time` (`_runBeforeSettleBoundary`: it
 * continues when the agent has queued messages). Each continued run reaches the boundary again, so the turn lasts
 * until the last child has reported.
 *
 * The hold ends when, whichever comes first:
 *
 * 1. a child's report, help request or error (through the parent sink,
 *    `parent-delivery.ts`), a background job's exit report
 *    (`background-command.ts`) or a tree letter (`message-receiver.ts`) was
 *    queued as a steer for this run: `wakeDurableTurn`; Pi continues the run;
 * 2. no child that reports to this session, and no background job it started,
 *    is left (`reportingWork`): the run settles, print mode disposes the
 *    session, and the process exits;
 * 3. the session shuts down (`session_shutdown`): Pi's print mode handles
 *    SIGTERM and SIGHUP by disposing the session, which emits it, and then
 *    exits; the parent's close policy stops or keeps the children as at any
 *    other parent exit.
 *
 * ADR 0006 rejected a long `agent_before_settle` hold because the handler
 * gets no abort signal, so it would swallow Escape. A print-mode session has
 * no Escape and no operator input; its only stops are signals, which end the
 * hold through (3). Interactive and RPC sessions never hold: an idle
 * interactive parent is woken by a later report instead.
 *
 * The hold starts only after a completed run: a run that ended in an error or
 * was aborted ends as before, and the parent's close policy applies to its
 * children (round 3 of the ticket 15 review, `design-decision.md`).
 *
 * The hold does not start when an earlier handler of the same boundary already
 * asked Pi to continue the run (`event.continue`): that request goes on at
 * once, and the next boundary holds. Needs-attention alerts that become due
 * during the hold end it as boundary entries (`continueHeldRun`, called by
 * `attention-alerts.ts`): the boundary continues once with all of them, as
 * the alerts' own boundary injection does. One steer per alert would cost one
 * continuation each under Pi's default steering mode (`one-at-a-time`).
 *
 * A watched background child (`PI_SUBAGENT_SESSION`) marks its session as a
 * durable wait from its first hold until the run settles
 * (`durable-wait-marker.ts`): its last text while it waits is no finished
 * answer, and its caller's watcher must not reap it as one.
 *
 * The hold opens no handle: it waits on the registries' change notifications
 * and on the wake. Each running child's watcher keeps the process alive (its
 * poll and output pipes, `background-watch.ts`), as does each running job's
 * process handle (`background-jobs.ts`), and once no child and no job is left
 * (2) nothing of the hold remains.
 *
 * `PI_SUBAGENT_DISABLE_DURABLE_TURN=1` turns it off: a print-mode parent then
 * waits for every launch in its tool call, as before ticket 15
 * (`src/tools/startup-invocation.ts`).
 *
 * Typebox-free: the receiver in the child extension graph reads the hold.
 */

const DISABLE_ENV = "PI_SUBAGENT_DISABLE_DURABLE_TURN";

/** The wakes of the holds in progress, shared by every evaluation of this module (a reload, the two extension graphs). */
interface DurableTurnSlot {
	wakes: Set<() => void>;
	/** Entries for the boundary of the held run (`continueHeldRun`), taken when the hold ends. */
	entries?: CustomMessageEntryDraft[];
}

declare global {
	/** Versioned like `piSubagentsOutstandingWorkV1`. */
	var piSubagentsDurableTurnV1: DurableTurnSlot | undefined;
}

const slot = (globalThis.piSubagentsDurableTurnV1 ??= { wakes: new Set() });

/** Whether a session in this Pi mode keeps its turn open for its children: print and JSON mode, unless turned off. */
export function durableTurnEnabled(mode: string, env: NodeJS.ProcessEnv = process.env): boolean {
	return (mode === "print" || mode === "json") && env[DISABLE_ENV] !== "1";
}

/**
 * Children of this process whose report comes to this session as a steer: not
 * owned by a waiting tool call (`allowSteerDelivery === false`), and not a
 * verified fan-out, whose detached supervisor delivers through adoption, which
 * starts no turn in print mode.
 */
function reportingChildren(): number {
	let count = 0;

	for (const running of outstandingWork.running.values()) {
		if (running.verifiedRunCancelDenied || running.verifiedRunDir) continue;

		if (running.allowSteerDelivery !== false) count++;
	}

	return count;
}

/**
 * The work this session waits for: children that report to it as a steer and
 * the background jobs it started, whose exit report comes the same way
 * (ADR 0007). The receiver's print-mode cutoff reads the same count.
 */
export function reportingWork(): number {
	return reportingChildren() + runningJobCount();
}

/** Observe changes of the reporting work: a child or a job starting or ending. */
export function subscribeReportingWork(listener: () => void): () => void {
	const unsubscribeChildren = outstandingWork.subscribeRunning(listener);
	const unsubscribeJobs = subscribeJobs(listener);

	return () => {
		unsubscribeChildren();
		unsubscribeJobs();
	};
}

/** A run is held right now: a steer sent now joins it when the hold ends. */
export function durableTurnHolding(): boolean {
	return slot.wakes.size > 0;
}

/** A report or a letter was queued for the run as a steer: end the hold, so Pi continues the run with it. */
export function wakeDurableTurn(): void {
	// Each wake removes itself; a Set iteration tolerates deleting the current entry.
	for (const wake of slot.wakes) wake();
}

/**
 * End the hold with entries the boundary records before Pi continues the run,
 * which it then does once with all of them. Only while a run is held
 * (`durableTurnHolding`); entries of one call and of calls before the hold
 * ends share that continuation.
 */
export function continueHeldRun(entries: CustomMessageEntryDraft[]): void {
	(slot.entries ??= []).push(...entries);
	wakeDurableTurn();
}

/** Hold until a wake, the session's shutdown, or no reporting child or job left. */
function holdWhileChildrenReport(): Promise<void> {
	if (reportingWork() === 0) return Promise.resolve();

	return new Promise((resolve) => {
		const end = () => {
			unsubscribe();
			slot.wakes.delete(end);
			resolve();
		};

		// The router removes a child from the registry just before it queues the child's report, in the same
		// synchronous step, and a job reports its end before its registry notifies, so the report is queued by the
		// time the boundary resumes.
		const unsubscribe = subscribeReportingWork(() => {
			if (reportingWork() === 0) end();
		});

		slot.wakes.add(end);
	});
}

/** The session file the caller's watcher reads (`PI_SUBAGENT_SESSION`); a top-level session has no watcher. */
function watchedSession(): string | undefined {
	return process.env.PI_SUBAGENT_SESSION || undefined;
}

function clearMarker(): void {
	const sessionFile = watchedSession();

	if (sessionFile) clearDurableWaitMarker(sessionFile);
}

export function installDurableTurn(pi: ExtensionAPI): void {
	pi.on("session_start", () => clearMarker());

	pi.on("agent_before_settle", async (event, ctx) => {
		// A run that ended in an error (or was aborted) ends as before the durable turn: holding would make the next
		// report or alert an implicit retry of a failed model request (design-decision.md, round 3).
		if (event.outcome !== "completed" || !durableTurnEnabled(ctx.mode) || reportingWork() === 0) return undefined;

		const sessionFile = watchedSession();

		if (sessionFile) writeDurableWaitMarker(sessionFile);

		// An earlier handler continues the run already; the boundary after that turn holds.
		if (event.continue) return undefined;
		await holdWhileChildrenReport();
		const entries = slot.entries?.splice(0) ?? [];

		// The alerts' own boundary policy (`attention-alerts.ts`): record always, continue only a completed run or an
		// already requested continuation. Pi replaces the boundary's entries with a handler's list, so keep earlier drafts.
		if (entries.length > 0) {
			return { entries: [...event.entries, ...entries], continue: event.outcome === "completed" || event.continue };
		}

		// Pi continues the run when a steer is queued; leaving `continue` unset keeps what earlier handlers decided.
		return undefined;
	});

	pi.on("agent_settled", () => clearMarker());

	pi.on("session_shutdown", () => {
		clearMarker();
		wakeDurableTurn();
	});
}
