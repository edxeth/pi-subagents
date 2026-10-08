/**
 * Result delivery for a launched verified fan-out.
 *
 * The launch half (launch.ts) hands off to `waitForVerifiedOutcome` once the
 * detached supervisor owns the run. This module owns the parent side of the
 * finish line: poll the durable manifest, deliver the result exactly once
 * under the lease/receipt handshake, and convert the manifest into the single
 * SubagentResult the parent routes.
 */
import { readFileSync } from "node:fs";
import type { SubagentParamsInput, SubagentResult } from "../../types.ts";
import { releaseSlots } from "../../runtime/spawn-width.ts";
import { waitForVerifiedRunResult } from "./client.ts";
import {
	acquireVerifiedRunDeliveryLease,
	releaseVerifiedRunDeliveryLease,
	verifiedRunResultGeneration,
	writeVerifiedRunDeliveryReceipt,
	type VerifiedRunApply,
	type VerifiedRunManifest,
	type VerifiedRunSelection,
} from "./types.ts";

/** After the wait aborts, give the cancel path a grace window to terminalize; null keeps the original error. */
async function settledAfterAbort(runDir: string): Promise<VerifiedRunManifest | null> {
	return waitForVerifiedRunResult(runDir, { timeoutMs: 10_000 }).catch(() => null);
}

export async function waitForVerifiedOutcome(
	runDir: string,
	runId: string,
	params: SubagentParamsInput,
	startTime: number,
	options: {
		signal: AbortSignal;
		reservedSlots: number;
		origin: { sessionId: string | null; sessionFile: string | null | undefined };
	},
): Promise<SubagentResult> {
	try {
		const manifest = await waitForVerifiedRunResult(runDir, { signal: options.signal });

		return deliverOnce(manifest, runDir, params, startTime, options.origin);
	} catch (error) {
		if (options.signal.aborted) {
			// The wait stopped (kill or parent shutdown), not the run: give the
			// cancel path a grace window to terminalize, then surface the state.
			const settled = await settledAfterAbort(runDir);

			if (settled) return deliverOnce(settled, runDir, params, startTime, options.origin);
		}

		throw error;
	} finally {
		if (options.reservedSlots > 0) releaseSlots(options.reservedSlots);
	}
}

/**
 * Deliver the run's result under the lease/receipt handshake: acquire the
 * delivery lease as the origin, tag the result with its deliveryId (the
 * steer carries it), then convert the lease into a durable receipt once the
 * deliveryId has persisted in the origin's own session file. A crash before
 * that persistence leaves the lease reclaimable — never a stranded result.
 */
function deliverOnce(
	manifest: VerifiedRunManifest,
	runDir: string,
	params: Pick<SubagentParamsInput, "name" | "task">,
	startTime: number,
	origin: { sessionId: string | null; sessionFile: string | null | undefined },
): SubagentResult {
	const result = verifiedRunToSubagentResult(manifest, runDir, params, startTime);
	const sessionId = origin.sessionId ?? manifest.request.parentSessionId;

	if (!sessionId) return result;

	const lease = acquireVerifiedRunDeliveryLease(runDir, {
		sessionId,
		expectedGeneration: verifiedRunResultGeneration(manifest),
	});

	if (!lease.acquired) {
		result.summary = `[llm-as-a-verifier ${manifest.runId}: run complete; its report was already delivered — report and ranking in ${runDir}]`;

		return result;
	}

	result.deliveryId = lease.deliveryId;
	watchOriginDeliveryPersisted(runDir, lease.deliveryId, sessionId, origin.sessionFile ?? undefined);

	return result;
}

/** Fire-and-forget on purpose: if this process dies before the steer
 * persists, no receipt is written and the lease stays reclaimable. */
function watchOriginDeliveryPersisted(
	runDir: string,
	deliveryId: string,
	sessionId: string,
	sessionFile: string | undefined,
): void {
	if (!sessionFile) {
		// Nothing to probe (ephemeral parent): the steer is best-effort, and
		// without a resumable file nobody can reclaim a receipt anyway.
		return;
	}

	const deadline = Date.now() + 10_000;

	const poll = (): void => {
		let persisted = false;

		try {
			persisted = readFileSync(sessionFile, "utf8").includes(deliveryId);
		} catch {
			// not flushed yet
		}

		if (persisted) {
			try {
				writeVerifiedRunDeliveryReceipt(runDir, { sessionId, deliveryId });
			} catch {
				// lost the receipt race or the result rotated: the other
				// writer proved delivery, or a retry owns the result now
			}

			return;
		}

		if (Date.now() < deadline) {
			const next = setTimeout(poll, 200);
			next.unref?.();

			return;
		}

		// Persistence never confirmed: release our lease so another
		// authorized session can retry instead of waiting for this pid to die.
		releaseVerifiedRunDeliveryLease(runDir, { sessionId, deliveryId });
	};

	const first = setTimeout(poll, 200);
	first.unref?.();
}

export function verifiedRunToSubagentResult(
	manifest: VerifiedRunManifest,
	runDir: string,
	params: Pick<SubagentParamsInput, "name" | "task">,
	startTime: number,
): SubagentResult {
	const result = manifest.result;
	const elapsed = (Date.now() - startTime) / 1000;

	if (!result) {
		return {
			name: params.name,
			task: params.task,
			summary: `llm-as-a-verifier run ${manifest.runId} is ${manifest.state} with no recorded result.`,
			exitCode: 1,
			elapsed,
			errorMessage: `run ${manifest.state} without a result`,
			sessionFile: manifest.request.candidates[0]?.sessionFile,
		};
	}

	if (result.ok && result.selection) {
		const selection = result.selection;
		const footer = verificationFooter(manifest, selection, result.apply, runDir);

		return {
			name: params.name,
			task: params.task,
			summary: `${selection.winnerReport}${footer}`,
			summarySource: "subagent",
			sessionFile: selection.winnerSessionFile,
			exitCode: 0,
			elapsed,
			outputTokens: undefined,
		};
	}

	return {
		name: params.name,
		task: params.task,
		summary: result.failure?.message ?? `llm-as-a-verifier run ${manifest.runId} failed.`,
		exitCode: 1,
		elapsed,
		errorMessage: result.failure ? `${result.failure.code}: ${result.failure.message}` : "run failed",
	};
}

/**
 * Compact verification footer (ticket 08): everything needed to audit the
 * selection — N, winner id, rank, criteria, verifier token usage, artifact
 * path — plus the inspect/undo commands for the applied winner. The rank is
 * the verifier's relative preference between attempts, not a grade.
 */
function verificationFooter(
	manifest: VerifiedRunManifest,
	selection: VerifiedRunSelection,
	apply: VerifiedRunApply | null,
	runDir: string,
): string {
	const usage = selection.usage;

	const applyLine = apply?.applied
		? `winner changes staged — inspect \`git diff --staged\`; undo only if the user asks: \`git reset --hard ${manifest.request.baseCommit}\``
		: apply
			? `winner not applied (${apply.code}); kept on branch \`${selection.winnerBranch}\``
			: `winner kept on branch \`${selection.winnerBranch}\``;

	return (
		`\n\n[llm-as-a-verifier ${manifest.runId}: winner w${selection.winnerIndex} of ` +
		`${manifest.request.candidateCount} attempts (${selection.distinctCandidates} distinct), ` +
		`rank ${selection.winnerScore.toFixed(3)}, criteria ${selection.criteria.join("+")}, ` +
		`verifier ${selection.model} (${usage.calls} calls, ${usage.inputTokens} in / ${usage.outputTokens} out tokens)\n` +
		`${applyLine}; artifacts ${runDir}]`
	);
}
