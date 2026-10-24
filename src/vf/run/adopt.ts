import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveArtifactProjectRoot } from "../../artifact-storage.ts";
import { runningSubagents, moduleAbortController } from "../../runtime/state.ts";
import {
	claimSpawnWidthSlot,
	getSpawnWidthLimit,
	releaseSlots,
	releaseSpawnWidthSlotOnCompletion,
	tryAcquireSlots,
} from "../../runtime/spawn-width.ts";
import {
	attachVerifiedRun,
	isVerifiedRunOrphaned,
	LegacyVerifiedRunError,
	listVerifiedRuns,
	respawnVerifiedSupervisor,
	waitForVerifiedRunResult,
} from "./client.ts";
import {
	acquireVerifiedRunDeliveryLease,
	authorizedRecipientIds,
	isLegacyVerifiedRun,
	isTerminalRunState,
	readVerifiedRunDeliveryReceipt,
	releaseVerifiedRunDeliveryLease,
	verifiedRunResultGeneration,
	writeVerifiedRunDeliveryReceipt,
	type VerifiedRunManifest,
} from "./types.ts";
import { verifiedRunToSubagentResult } from "./launch-delivery.ts";
import { verifiedRunsBaseDir } from "./launch.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";

/**
 * Reattach: collect verified fan-out results across parent sessions.
 *
 * Runs live in a project-scoped artifacts dir and are owned by detached
 * supervisors, so a parent that quit, reloaded, or was replaced finds them
 * again on session start: finished runs are delivered exactly once (delivery
 * lease plus receipt), live runs get a watcher registered so the result steers in when
 * the supervisor terminalizes, and orphaned runs get a replacement
 * supervisor that adopts the still-running candidates.
 */

const adoptedRunDirs = new Set<string>();

const noticedRunDirs = new Set<string>();

declare global {
	/**
	 * `<session id>\0<run dir>` of every legacy refusal already shown to that
	 * session. Kept across module evaluations like `piSubagentsOutstandingWorkV1`:
	 * a `/reload` evaluates this module afresh but is the same session.
	 */
	var piSubagentsShownLegacyRefusalsV1: Set<string> | undefined;
}

const shownLegacyRefusals = (globalThis.piSubagentsShownLegacyRefusalsV1 ??= new Set());

export interface AdoptedRunOutcome {
	runDir: string;
	runId: string;
	action:
		| "delivered"
		| "watching"
		| "respawned"
		| "already-delivered"
		| "already-tracked"
		| "awaiting-origin"
		| "lease-held"
		| "rotated"
		| "unconfirmed"
		| "foreign"
		| "legacy-refused";
}

interface AdoptVerifiedRunsOptions {
	sessionId?: string;
	/** Confirms the deliveryId persisted in the receiving session's transcript. */
	confirmPersisted?: (deliveryId: string) => Promise<boolean>;
	/** False to deliver without triggering a model turn (print-mode `-p`
	 * sessions have no turn to trigger at startup). Default true. */
	triggerTurn?: boolean;
	updateWidget?: () => void;
	/**
	 * Shows the user a notice outside the transcript: a run this version
	 * refuses to drive. Returns false when the session could not show it (its
	 * context went stale), so a later start of the session shows it again.
	 */
	notify?: (message: string) => boolean;
}

/** Map a failed lease acquisition to its adopt outcome. */
function leaseFailureAction(reason: "delivered" | "live-lease" | "rotated"): AdoptedRunOutcome["action"] {
	return reason === "delivered" ? "already-delivered" : reason === "rotated" ? "rotated" : "lease-held";
}

/** A non-recipient learns only where the winner went (its branch, or a legacy run's staged changes), once per run and never the report. */
function noticeNonRecipient(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	sessionId: string,
): void {
	if (noticedRunDirs.has(runDir)) return;
	sendProvenanceNotice(pi, manifest, runDir, sessionId);
	noticedRunDirs.add(runDir);
}

/** Deliver a settled run exactly once, honoring receipt, recipients, and generation fencing. */
async function adoptTerminalRun(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	options: AdoptVerifiedRunsOptions,
): Promise<AdoptedRunOutcome> {
	const sessionId = options.sessionId ?? "";

	if (readVerifiedRunDeliveryReceipt(runDir)?.sessionId === sessionId) {
		return { runDir, runId: manifest.runId, action: "already-delivered" };
	}

	if (!authorizedRecipientIds(manifest).includes(sessionId)) {
		noticeNonRecipient(pi, manifest, runDir, sessionId);

		return { runDir, runId: manifest.runId, action: "awaiting-origin" };
	}

	// Fence against rotation: a retry between our snapshot and this
	// acquisition must not deliver the stale report.
	const lease = acquireVerifiedRunDeliveryLease(runDir, {
		sessionId,
		expectedGeneration: verifiedRunResultGeneration(manifest),
	});

	if (!lease.acquired) {
		return { runDir, runId: manifest.runId, action: leaseFailureAction(lease.reason) };
	}

	// oxlint-disable-next-line no-await-in-loop -- sequential: one run's delivery handshake completes before the next run's lease is taken.
	const confirmed = await deliverWithReceipt(pi, manifest, runDir, {
		sessionId,
		deliveryId: lease.deliveryId,
		confirmPersisted: options.confirmPersisted,
		triggerTurn: options.triggerTurn ?? true,
	});

	if (confirmed) {
		return { runDir, runId: manifest.runId, action: "delivered" };
	}

	// No receipt: the report may or may not have landed; release
	// our lease so another authorized session can retry, and do
	// not memoize delivery on in-process memory.
	releaseVerifiedRunDeliveryLease(runDir, { sessionId, deliveryId: lease.deliveryId });

	return { runDir, runId: manifest.runId, action: "unconfirmed" };
}

/** Start a supervisor that only finishes a final run's attempt cleanup; a concurrent session may have started one first. */
function respawnForCleanup(runDir: string): void {
	try {
		respawnVerifiedSupervisor(runDir);
	} catch {
		// The care lease or a live supervisor means another session already finishes it; the sweep covers the rest.
	}
}

/** Watch a live run, respawning an orphaned supervisor first; tracking is idempotent per process. */
function adoptLiveRun(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	snapshot: Parameters<typeof isVerifiedRunOrphaned>[0],
	options: AdoptVerifiedRunsOptions,
): AdoptedRunOutcome {
	if (adoptedRunDirs.has(runDir)) {
		return { runDir, runId: manifest.runId, action: "already-tracked" };
	}

	let respawned = false;

	if (isVerifiedRunOrphaned(snapshot)) {
		try {
			respawnVerifiedSupervisor(runDir);
			respawned = true;
		} catch (error) {
			// A legacy run without its old supervisor never finishes: no watcher, only the cleanup it needs.
			if (error instanceof LegacyVerifiedRunError) return refuseLegacyRun(manifest, runDir, error, options);
			// Otherwise a concurrent parent may have respawned first; the watcher
			// below still collects the result.
		}
	}

	registerAdoptedWatcher(pi, manifest, runDir, options);
	adoptedRunDirs.add(runDir);

	return { runDir, runId: manifest.runId, action: respawned ? "respawned" : "watching" };
}

/** Tell each session once that this version will not drive the legacy run, and what to clean by hand; once means once shown. */
function refuseLegacyRun(
	manifest: VerifiedRunManifest,
	runDir: string,
	error: LegacyVerifiedRunError,
	options: AdoptVerifiedRunsOptions,
): AdoptedRunOutcome {
	const key = `${options.sessionId ?? ""}\0${runDir}`;

	if (!shownLegacyRefusals.has(key) && options.notify?.(error.message)) shownLegacyRefusals.add(key);

	return { runDir, runId: manifest.runId, action: "legacy-refused" };
}

export async function adoptVerifiedRuns(
	pi: Pick<ExtensionAPI, "sendMessage">,
	cwd: string,
	options: AdoptVerifiedRunsOptions = {},
): Promise<AdoptedRunOutcome[]> {
	const outcomes: AdoptedRunOutcome[] = [];

	for (const runDir of listVerifiedRuns(verifiedRunsBaseDir(cwd))) {
		let snapshot;

		try {
			snapshot = attachVerifiedRun(runDir);
		} catch {
			continue; // foreign or unreadable entry; not ours to adopt
		}

		const { manifest } = snapshot;

		if (resolveArtifactProjectRoot(manifest.request.sourceRepo) !== resolveArtifactProjectRoot(cwd)) {
			outcomes.push({ runDir, runId: manifest.runId, action: "foreign" });
			continue;
		}

		let outcome: AdoptedRunOutcome;

		if (isTerminalRunState(manifest.state)) {
			// Decision 16: a final run whose supervisor stopped during the attempt cleanup gets one that finishes it.
			if (isVerifiedRunOrphaned(snapshot)) respawnForCleanup(runDir);

			// oxlint-disable-next-line no-await-in-loop -- sequential: one run's delivery handshake completes before the next run's lease is taken.
			outcome = await adoptTerminalRun(pi, manifest, runDir, options);
		} else {
			outcome = adoptLiveRun(pi, manifest, runDir, snapshot, options);
		}

		outcomes.push(outcome);
	}

	return outcomes;
}

function registerAdoptedWatcher(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	options: {
		sessionId?: string;
		confirmPersisted?: (deliveryId: string) => Promise<boolean>;
		triggerTurn?: boolean;
		updateWidget?: () => void;
	},
): void {
	const authorized = authorizedRecipientIds(manifest).includes(options.sessionId ?? "");
	// An authorized adopter stands in for the origin and holds the fan-out's
	// width; a non-recipient observer reserves nothing. The candidates are
	// already paid for and running, so watching without a slot when the width
	// is full stays the lesser evil — and never releases slots it did not
	// acquire.
	const acquireCount = authorized ? manifest.request.candidateCount : 0;
	const slotsAcquired = acquireCount > 0 && tryAcquireSlots(acquireCount, getSpawnWidthLimit());
	const reserved = slotsAcquired ? manifest.request.candidateCount - 1 : 0;

	const running: RunningSubagent = {
		id: manifest.runId.slice(-8),
		name: manifest.request.name,
		task: manifest.request.taskPrompt,
		title: manifest.request.title,
		agent: manifest.request.agent,
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "continue",
		blocking: false,
		async: true,
		autoExit: true,
		noSession: false,
		startTime: Date.parse(manifest.createdAt) || Date.now(),
		sessionFile: manifest.request.candidates[0]?.sessionFile ?? "",
		verifiedRunDir: runDir,
		verifiedRunId: manifest.runId,
		verifiedRunCancelDenied: !authorizedRecipientIds(manifest).includes(options.sessionId ?? ""),
	};

	running.completionPromise = releaseSpawnWidthSlotOnCompletion(
		running,
		(async (): Promise<SubagentResult> => {
			try {
				let final;

				try {
					final = await waitForVerifiedRunResult(runDir, {
						signal: moduleAbortController.signal,
					});
				} catch {
					// Session shutdown aborts the watch by design (parent-close
					// policy continue): the detached supervisor owns the run and
					// delivery stays on disk for the authorized recipient. This
					// catch is load-bearing — an unhandled rejection here killed
					// live `-p` sessions at exit.
					return {
						name: manifest.request.name,
						task: manifest.request.taskPrompt,
						summary:
							`[llm-as-a-verifier ${manifest.runId}: this session stopped watching; ` +
							`the detached run continues and its report stays with the run (${runDir})]`,
						exitCode: 0,
						elapsed: (Date.now() - running.startTime) / 1000,
						sessionFile: manifest.request.candidates[0]?.sessionFile,
					};
				}

				const result = verifiedRunToSubagentResult(
					final,
					runDir,
					{
						name: manifest.request.name,
						task: manifest.request.taskPrompt,
					},
					running.startTime,
				);

				if (authorizedRecipientIds(final).includes(options.sessionId ?? "")) {
					const sessionId = options.sessionId ?? "";

					const lease = acquireVerifiedRunDeliveryLease(runDir, {
						sessionId,
						expectedGeneration: verifiedRunResultGeneration(final),
					});

					if (lease.acquired) {
						const confirmed = await deliverWithReceipt(pi, final, runDir, {
							sessionId,
							deliveryId: lease.deliveryId,
							confirmPersisted: options.confirmPersisted,
							triggerTurn: options.triggerTurn ?? true,
						});

						if (!confirmed) {
							releaseVerifiedRunDeliveryLease(runDir, { sessionId, deliveryId: lease.deliveryId });
						}
					}
				} else if (!noticedRunDirs.has(runDir) && sendProvenanceNotice(pi, final, runDir, options.sessionId ?? "")) {
					// The observer watched this run finish: it learns where the
					// winner went in its repo, without ever seeing the report.
					noticedRunDirs.add(runDir);
				}

				return result;
			} finally {
				if (reserved > 0) releaseSlots(reserved);
				runningSubagents.delete(running.id);
				options.updateWidget?.();
			}
		})(),
	);

	if (slotsAcquired) claimSpawnWidthSlot(running);
	runningSubagents.set(running.id, running);
	options.updateWidget?.();
}

/**
 * Send first, prove persistence second: a crash before the receipt is
 * written leaves the lease reclaimable instead of stranding the result.
 */
async function deliverWithReceipt(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	info: {
		sessionId: string;
		deliveryId: string;
		confirmPersisted?: (deliveryId: string) => Promise<boolean>;
		triggerTurn?: boolean;
	},
): Promise<boolean> {
	deliverVerifiedRunResult(pi, manifest, runDir, info.deliveryId, info.triggerTurn ?? true);
	const persisted = info.confirmPersisted ? await info.confirmPersisted(info.deliveryId) : true;

	if (persisted) {
		try {
			writeVerifiedRunDeliveryReceipt(runDir, { sessionId: info.sessionId, deliveryId: info.deliveryId });
		} catch {
			// The result rotated or another writer proved delivery first.
			return false;
		}
	}

	return persisted;
}

function deliverVerifiedRunResult(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	deliveryId: string,
	triggerTurn: boolean,
): void {
	const result = verifiedRunToSubagentResult(
		manifest,
		runDir,
		{ name: manifest.request.name, task: manifest.request.taskPrompt },
		Date.parse(manifest.createdAt) || Date.now(),
	);

	const selection = manifest.result?.selection ?? null;
	pi.sendMessage(
		{
			customType: "subagent_result",
			content: result.summary,
			display: true,
			details: {
				id: manifest.runId.slice(-8),
				name: manifest.request.name,
				task: manifest.request.taskPrompt,
				agent: manifest.request.agent,
				mode: "background",
				status: manifest.state === "completed" ? "completed" : "failed",
				deliveryState: "detached",
				parentClosePolicy: "continue",
				async: true,
				exitCode: result.exitCode,
				elapsed: result.elapsed,
				sessionFile: selection?.winnerSessionFile ?? manifest.request.candidates[0]?.sessionFile,
				verifiedRunId: manifest.runId,
				deliveryId,
				errorMessage: result.errorMessage,
			},
		},
		{ triggerTurn, deliverAs: "steer" },
	);
}

/**
 * The provenance line for a non-recipient, or null when the run left nothing
 * in this repository to point at. A version-4 run hands its winner back on a
 * branch (plan decision 16), which every checkout of the repository sees; a
 * legacy run that applied its winner staged changes in the parent checkout.
 */
function provenanceNoticeText(manifest: VerifiedRunManifest, runDir: string): string | null {
	const result = manifest.result;
	const origin = `(origin session ${manifest.request.parentSessionId ?? "unknown"}; this session is not a recipient)`;
	const tail = `The report and ranking stay with the run: ${runDir}`;

	if (isLegacyVerifiedRun(manifest)) {
		if (!result?.apply?.applied) return null;

		return (
			`[llm-as-a-verifier ${manifest.runId}] A detached supervisor staged this run's winner in this repository ` +
			`${origin}. Inspect \`git diff --staged\`. ${tail}`
		);
	}

	if (!result?.handoff) return null;

	return (
		`[llm-as-a-verifier ${manifest.runId}] A detached supervisor handed back this run's winner on branch ` +
		`\`${result.handoff.branch}\` in this repository ${origin}. Nothing was staged in any checkout. ${tail}`
	);
}

/**
 * A non-recipient session sharing this repo must never be surprised by what a
 * run left in it: send a terse, no-turn provenance note (never the winner
 * report) whenever the run handed back or staged a winner and this session
 * did not receive the delivery itself. Returns whether a note was sent.
 */
function sendProvenanceNotice(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	sessionId: string,
): boolean {
	const content = provenanceNoticeText(manifest, runDir);

	if (content === null) return false;

	pi.sendMessage(
		{
			customType: "subagent_result",
			content,
			display: true,
			details: {
				provenance: true,
				id: manifest.runId.slice(-8),
				verifiedRunId: manifest.runId,
				sessionId,
			},
		},
		{ triggerTurn: false, deliverAs: "steer" },
	);

	return true;
}
