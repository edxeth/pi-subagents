import { readFileSync } from "node:fs";
import { traceSubagentLaunch } from "../../launch/process/trace.ts";
import {
	acquireVerifiedRunDeliveryLease,
	releaseVerifiedRunDeliveryLease,
	writeVerifiedRunDeliveryReceipt,
} from "./run-leases.ts";
import { verifiedRunResultGeneration, type VerifiedRunManifest } from "./types.ts";

const CONFIRM_POLL_MS = 150;

export interface DeliveryRecipient {
	sessionId: string;
	sessionFile: string | undefined;
}

interface ConfirmationWindow {
	timeoutMs: number;
	holdsProcess: boolean;
}

export const ADOPTED_REPORT_WINDOW: ConfirmationWindow = { timeoutMs: 5_000, holdsProcess: true };

export const LAUNCHED_REPORT_WINDOW: ConfirmationWindow = { timeoutMs: 10_000, holdsProcess: false };

function transcriptHolds(sessionFile: string, deliveryId: string) {
	try {
		return readFileSync(sessionFile, "utf8").includes(deliveryId);
	} catch {
		// WARNING: Pi creates a session file only with the first assistant message, so an unreadable one is asked again.
		return false;
	}
}

async function confirmInTranscript(sessionFile: string, deliveryId: string, window: ConfirmationWindow) {
	const deadline = Date.now() + window.timeoutMs;

	while (Date.now() < deadline) {
		if (transcriptHolds(sessionFile, deliveryId)) return true;

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous delay so the deadline bounds the wait.
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, CONFIRM_POLL_MS);

			if (!window.holdsProcess) timer.unref();
		});
	}

	return false;
}

export function claimVerifiedRunDelivery(
	runDir: string,
	manifest: VerifiedRunManifest,
	recipient: DeliveryRecipient,
	window: ConfirmationWindow,
) {
	const { sessionId, sessionFile } = recipient;

	const lease = acquireVerifiedRunDeliveryLease(runDir, {
		sessionId,
		expectedGeneration: verifiedRunResultGeneration(manifest),
	});

	if (!lease.acquired) return { claimed: false, reason: lease.reason } as const;

	const delivery = { sessionId, deliveryId: lease.deliveryId };

	return {
		claimed: true,
		deliveryId: lease.deliveryId,
		// WARNING: a session without a file lives only in this process, so its report is delivered once it is sent.
		async settle() {
			try {
				const confirmed =
					sessionFile === undefined || (await confirmInTranscript(sessionFile, lease.deliveryId, window));

				if (confirmed) {
					writeVerifiedRunDeliveryReceipt(runDir, delivery);

					return true;
				}
			} catch (error) {
				traceSubagentLaunch("verified-run.delivery-unrecorded", { ...delivery, runDir, error: String(error) });
			}

			releaseVerifiedRunDeliveryLease(runDir, delivery);

			return false;
		},
	} as const;
}
