import { readFileSync } from "node:fs";
import type { SubagentParamsInput, SubagentResult } from "../../types.ts";
import { releaseSlots } from "../../runtime/spawn-width.ts";
import { waitForVerifiedRunResult } from "./client.ts";
import { isVerifiedRunFinal } from "./run-finality.ts";
import {
	acquireVerifiedRunDeliveryLease,
	isLegacyVerifiedRun,
	releaseVerifiedRunDeliveryLease,
	verifiedRunResultGeneration,
	writeVerifiedRunDeliveryReceipt,
	type VerifiedRunApply,
	type VerifiedRunManifest,
	type VerifiedRunSelection,
} from "./types.ts";

async function settledAfterAbort(runDir: string) {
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
) {
	try {
		const manifest = await waitForVerifiedRunResult(runDir, { signal: options.signal });

		return deliverOnce(manifest, runDir, params, startTime, options.origin);
	} catch (error) {
		if (options.signal.aborted) {
			const settled = await settledAfterAbort(runDir);

			if (settled) return deliverOnce(settled, runDir, params, startTime, options.origin);
		}

		throw error;
	} finally {
		if (options.reservedSlots > 0) releaseSlots(options.reservedSlots);
	}
}

function deliverOnce(
	manifest: VerifiedRunManifest,
	runDir: string,
	params: Pick<SubagentParamsInput, "name" | "task">,
	startTime: number,
	origin: { sessionId: string | null; sessionFile: string | null | undefined },
) {
	const result: SubagentResult = verifiedRunToSubagentResult(manifest, runDir, params, startTime);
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

function watchOriginDeliveryPersisted(
	runDir: string,
	deliveryId: string,
	sessionId: string,
	sessionFile: string | undefined,
) {
	if (!sessionFile) {
		return;
	}

	const deadline = Date.now() + 10_000;

	const poll = () => {
		let persisted = false;

		try {
			persisted = readFileSync(sessionFile, "utf8").includes(deliveryId);
		} catch {}

		if (persisted) {
			try {
				writeVerifiedRunDeliveryReceipt(runDir, { sessionId, deliveryId });
			} catch {}

			return;
		}

		if (Date.now() < deadline) {
			const next = setTimeout(poll, 200);
			next.unref?.();

			return;
		}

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
) {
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
		} satisfies SubagentResult;
	}

	if (result.ok && result.selection) {
		const selection = result.selection;
		const handoff = isLegacyVerifiedRun(manifest) || !result.handoff ? "" : `\n\n${result.handoff.text}`;
		const footer = verificationFooter(manifest, selection, result.apply, runDir);

		return {
			name: params.name,
			task: params.task,
			summary: `${selection.winnerReport}${handoff}${footer}`,
			summarySource: "subagent",
			sessionFile: selection.winnerSessionFile,
			exitCode: 0,
			elapsed,
			outputTokens: undefined,
		} satisfies SubagentResult;
	}

	const branches = isLegacyVerifiedRun(manifest) ? "" : attemptBranchesFooter(manifest, runDir);

	return {
		name: params.name,
		task: params.task,
		summary: `${result.failure?.message ?? `llm-as-a-verifier run ${manifest.runId} failed.`}${branches}`,
		exitCode: 1,
		elapsed,
		errorMessage: result.failure ? `${result.failure.code}: ${result.failure.message}` : "run failed",
	} satisfies SubagentResult;
}

function attemptLocations(manifest: VerifiedRunManifest, exclude: number | null) {
	const finals = manifest.result?.attempts;

	return manifest.request.candidates
		.filter((spec) => spec.index !== exclude)
		.map((spec) => {
			const final = finals?.find((attempt) => attempt.index === spec.index);
			const keptFolder = final === undefined || final.outcome !== "removed";
			const stopRescue = manifest.candidates.find((runtime) => runtime.index === spec.index)?.rescue?.branch;
			const rescueBranch = final?.rescueBranch ?? stopRescue;
			const rescue = rescueBranch ? `, rescue branch \`${rescueBranch}\`` : "";

			return `w${spec.index} \`${spec.internalBranch}\`${rescue}${keptFolder ? `, folder ${spec.worktree}` : ""}`;
		});
}

function attemptBranchesFooter(manifest: VerifiedRunManifest, runDir: string) {
	const final = isVerifiedRunFinal(manifest);

	const intro = final
		? "no winner was handed back; the attempt branches stay"
		: "the run is not final; every attempt folder and branch stays until it is";

	return `\n\n[llm-as-a-verifier ${manifest.runId}: ${intro}: ${attemptLocations(manifest, null).join("; ")}; artifacts ${runDir}]`;
}

function handbackLine(manifest: VerifiedRunManifest, selection: VerifiedRunSelection) {
	const runnersUp = attemptLocations(manifest, selection.winnerIndex);
	const others = runnersUp.length > 0 ? `; the other attempts' branches stay: ${runnersUp.join("; ")}` : "";

	return `winner handed back on branch \`${selection.winnerBranch}\`, nothing was staged in the parent checkout${others}`;
}

function verificationFooter(
	manifest: VerifiedRunManifest,
	selection: VerifiedRunSelection,
	apply: VerifiedRunApply | null,
	runDir: string,
) {
	const usage = selection.usage;

	const applyLine = !isLegacyVerifiedRun(manifest)
		? handbackLine(manifest, selection)
		: apply?.applied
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
