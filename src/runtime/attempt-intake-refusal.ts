import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimLetter, deleteClaimedLetter, listPendingLetters, writeReceipt } from "../session/inbox.ts";

const VERIFIER_ATTEMPT_REFUSAL = "verifier attempts receive no messages";

const ATTEMPT_POLL_INTERVAL_MS = 1000;

export function installAttemptIntakeRefusal(
	pi: ExtensionAPI,
	inbox: string,
	options: { pollIntervalMs?: number } = {},
) {
	let poll: ReturnType<typeof setInterval> | undefined;

	function refuseAll() {
		for (const name of listPendingLetters(inbox)) {
			const claimed = claimLetter(inbox, name);

			if (!claimed) continue;
			deleteClaimedLetter(claimed.path);
			writeReceipt(inbox, { id: claimed.id, verdict: "dropped", detail: VERIFIER_ATTEMPT_REFUSAL });
		}
	}

	function stop() {
		clearInterval(poll);
		poll = undefined;
	}

	pi.on("session_start", () => {
		stop();
		poll = setInterval(() => {
			try {
				refuseAll();
			} catch (error) {
				console.error(`pi-subagents: refusing letters in the attempt inbox ${inbox} failed: ${String(error)}`);
			}
		}, options.pollIntervalMs ?? ATTEMPT_POLL_INTERVAL_MS);
		poll.unref();
	});

	pi.on("session_shutdown", stop);
}
