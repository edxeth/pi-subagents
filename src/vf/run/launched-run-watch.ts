import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { acceptedOperatorStop, waitForVerifiedRunResult } from "./client.ts";
import { claimVerifiedRunDelivery, type DeliveryRecipient, LAUNCHED_REPORT_WINDOW } from "./result-delivery.ts";
import { verifiedRunToSubagentResult } from "./run-report.ts";
import type { VerifiedRunManifest } from "./types.ts";

const CANCEL_SETTLE_MS = 10_000;

type LaunchedRun = Pick<RunningSubagent, "name" | "task" | "startTime" | "operatorStop">;

export async function awaitLaunchedRun(
	launched: LaunchedRun,
	runDir: string,
	origin: DeliveryRecipient,
	signal: AbortSignal,
) {
	let manifest: VerifiedRunManifest;

	try {
		manifest = await waitForVerifiedRunResult(runDir, { signal });
	} catch (error) {
		if (!signal.aborted) throw error;

		try {
			manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: CANCEL_SETTLE_MS });
		} catch {
			launched.operatorStop = acceptedOperatorStop(runDir, launched.operatorStop);

			throw error;
		}
	}

	launched.operatorStop = acceptedOperatorStop(runDir, launched.operatorStop);

	return reportToOrigin(launched, runDir, manifest, origin);
}

function reportToOrigin(
	launched: LaunchedRun,
	runDir: string,
	manifest: VerifiedRunManifest,
	origin: DeliveryRecipient,
) {
	const result: SubagentResult = verifiedRunToSubagentResult(manifest, runDir, launched, launched.startTime);

	if (manifest.state === "cancelled") result.verifiedRunCancelled = true;

	if (!origin.sessionId) return result;
	const delivery = claimVerifiedRunDelivery(runDir, manifest, origin, LAUNCHED_REPORT_WINDOW);

	if (delivery.claimed) {
		result.deliveryId = delivery.deliveryId;
		void delivery.settle();
	} else {
		result.summary = `[llm-as-a-verifier ${manifest.runId}: run complete; its report was already delivered — report and ranking in ${runDir}]`;
	}

	return result;
}
