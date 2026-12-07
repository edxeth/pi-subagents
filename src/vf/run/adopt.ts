import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveArtifactProjectRoot } from "../../artifact-storage.ts";
import { runningSubagents, moduleAbortController } from "../../runtime/state.ts";
import {
	claimSpawnWidthSlot,
	getSpawnWidthConfigError,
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

const adoptedRunDirs = new Set<string>();

const noticedRunDirs = new Set<string>();

declare global {
	var piSubagentsShownLegacyRefusalsV1: Set<string> | undefined;
}

const shownLegacyRefusals = (globalThis.piSubagentsShownLegacyRefusalsV1 ??= new Set());

interface AdoptedRunOutcome {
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
	confirmPersisted?: (deliveryId: string) => Promise<boolean>;
	triggerTurn?: boolean;
	updateWidget?: () => void;
	notify?: (message: string) => boolean;
}

function leaseFailureAction(reason: "delivered" | "live-lease" | "rotated") {
	return reason === "delivered" ? "already-delivered" : reason === "rotated" ? "rotated" : "lease-held";
}

function noticeNonRecipient(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	sessionId: string,
) {
	if (noticedRunDirs.has(runDir)) return;
	sendProvenanceNotice(pi, manifest, runDir, sessionId);
	noticedRunDirs.add(runDir);
}

async function adoptTerminalRun(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	options: AdoptVerifiedRunsOptions,
) {
	const sessionId = options.sessionId ?? "";

	if (readVerifiedRunDeliveryReceipt(runDir)?.sessionId === sessionId) {
		return { runDir, runId: manifest.runId, action: "already-delivered" } satisfies AdoptedRunOutcome;
	}

	if (!authorizedRecipientIds(manifest).includes(sessionId)) {
		noticeNonRecipient(pi, manifest, runDir, sessionId);

		return { runDir, runId: manifest.runId, action: "awaiting-origin" } satisfies AdoptedRunOutcome;
	}

	const lease = acquireVerifiedRunDeliveryLease(runDir, {
		sessionId,
		expectedGeneration: verifiedRunResultGeneration(manifest),
	});

	if (!lease.acquired) {
		return { runDir, runId: manifest.runId, action: leaseFailureAction(lease.reason) } satisfies AdoptedRunOutcome;
	}

	// oxlint-disable-next-line no-await-in-loop -- sequential: one run's delivery handshake completes before the next run's lease is taken.
	const confirmed = await deliverWithReceipt(pi, manifest, runDir, {
		sessionId,
		deliveryId: lease.deliveryId,
		confirmPersisted: options.confirmPersisted,
		triggerTurn: options.triggerTurn ?? true,
	});

	if (confirmed) {
		return { runDir, runId: manifest.runId, action: "delivered" } satisfies AdoptedRunOutcome;
	}

	releaseVerifiedRunDeliveryLease(runDir, { sessionId, deliveryId: lease.deliveryId });

	return { runDir, runId: manifest.runId, action: "unconfirmed" } satisfies AdoptedRunOutcome;
}

function respawnForCleanup(runDir: string) {
	try {
		respawnVerifiedSupervisor(runDir);
	} catch {}
}

function adoptLiveRun(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	snapshot: Parameters<typeof isVerifiedRunOrphaned>[0],
	options: AdoptVerifiedRunsOptions,
) {
	if (adoptedRunDirs.has(runDir)) {
		return { runDir, runId: manifest.runId, action: "already-tracked" } satisfies AdoptedRunOutcome;
	}

	let respawned = false;

	if (isVerifiedRunOrphaned(snapshot)) {
		try {
			respawnVerifiedSupervisor(runDir);
			respawned = true;
		} catch (error) {
			if (error instanceof LegacyVerifiedRunError) return refuseLegacyRun(manifest, runDir, error, options);
		}
	}

	registerAdoptedWatcher(pi, manifest, runDir, options);
	adoptedRunDirs.add(runDir);

	return { runDir, runId: manifest.runId, action: respawned ? "respawned" : "watching" } satisfies AdoptedRunOutcome;
}

function refuseLegacyRun(
	manifest: VerifiedRunManifest,
	runDir: string,
	error: LegacyVerifiedRunError,
	options: AdoptVerifiedRunsOptions,
) {
	const key = `${options.sessionId ?? ""}\0${runDir}`;

	if (!shownLegacyRefusals.has(key) && options.notify?.(error.message)) shownLegacyRefusals.add(key);

	return { runDir, runId: manifest.runId, action: "legacy-refused" } satisfies AdoptedRunOutcome;
}

export async function adoptVerifiedRuns(
	pi: Pick<ExtensionAPI, "sendMessage">,
	cwd: string,
	options: AdoptVerifiedRunsOptions = {},
) {
	const outcomes: AdoptedRunOutcome[] = [];

	for (const runDir of listVerifiedRuns(verifiedRunsBaseDir(cwd))) {
		let snapshot;

		try {
			snapshot = attachVerifiedRun(runDir);
		} catch {
			continue;
		}

		const { manifest } = snapshot;

		if (resolveArtifactProjectRoot(manifest.request.sourceRepo) !== resolveArtifactProjectRoot(cwd)) {
			outcomes.push({ runDir, runId: manifest.runId, action: "foreign" });
			continue;
		}

		let outcome: AdoptedRunOutcome;

		if (isTerminalRunState(manifest.state)) {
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
) {
	const authorized = authorizedRecipientIds(manifest).includes(options.sessionId ?? "");
	const acquireCount = authorized ? manifest.request.candidateCount : 0;
	const adoptLimit = getSpawnWidthConfigError() === undefined ? getSpawnWidthLimit() : null;
	const slotsAcquired = acquireCount > 0 && tryAcquireSlots(acquireCount, adoptLimit);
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
		(async () => {
			try {
				let final;

				try {
					final = await waitForVerifiedRunResult(runDir, {
						signal: moduleAbortController.signal,
					});
				} catch {
					// WARNING: this catch is load-bearing: an unhandled rejection from the shutdown-aborted watch kills live `-p` sessions at exit.
					return {
						name: manifest.request.name,
						task: manifest.request.taskPrompt,
						summary:
							`[llm-as-a-verifier ${manifest.runId}: this session stopped watching; ` +
							`the detached run continues and its report stays with the run (${runDir})]`,
						exitCode: 0,
						elapsed: (Date.now() - running.startTime) / 1000,
						sessionFile: manifest.request.candidates[0]?.sessionFile,
					} satisfies SubagentResult;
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
) {
	deliverVerifiedRunResult(pi, manifest, runDir, info.deliveryId, info.triggerTurn ?? true);
	const persisted = info.confirmPersisted ? await info.confirmPersisted(info.deliveryId) : true;

	if (persisted) {
		try {
			writeVerifiedRunDeliveryReceipt(runDir, { sessionId: info.sessionId, deliveryId: info.deliveryId });
		} catch {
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
) {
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

function provenanceNoticeText(manifest: VerifiedRunManifest, runDir: string) {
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

function sendProvenanceNotice(
	pi: Pick<ExtensionAPI, "sendMessage">,
	manifest: VerifiedRunManifest,
	runDir: string,
	sessionId: string,
) {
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
